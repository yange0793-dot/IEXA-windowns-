import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { JsonStore } from '../persistence/JsonStore';
import { stripBom } from '../persistence/stripBom';
import { PathSandbox } from '../security/PathSandbox';

export interface MemorySource {
  sessionId: string;
  messageId: string;
  role: 'user' | 'tool' | 'legacy' | 'manual';
  quote: string;
  createdAt: number;
}

export interface MemoryFact {
  id: string;
  key: string;
  content: string;
  kind: 'fact' | 'preference' | 'procedure' | 'lesson';
  aliases: string[];
  revision: number;
  status: 'active' | 'forgotten';
  sources: MemorySource[];
  createdAt: number;
  updatedAt: number;
}

export interface MemoryInput {
  content: string;
  key?: string;
  kind?: MemoryFact['kind'];
  aliases?: string[];
  sources?: MemorySource[];
  replacesId?: string;
  expectedRevision?: number;
  automatic?: boolean;
}

export class MemoryStoreError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'MemoryStoreError';
  }
}

interface MemoryEntry { fact: MemoryFact; history: MemoryFact[]; contentHashes: string[]; }
interface LegacyImport { file: string; hash: string; chunks: string[]; }
interface MemoryData { version: 1; entries: MemoryEntry[]; legacyImports: LegacyImport[]; }
export interface MemoryUpsertResult { fact: MemoryFact; created: boolean; changed: boolean; }

const writes = new Map<string, Promise<void>>();
const kinds = new Set(['fact', 'preference', 'procedure', 'lesson']);
const roles = new Set(['user', 'tool', 'legacy', 'manual']);
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const keyOf = (key: string): string => key.normalize('NFKC').trim().toLowerCase();
const samePath = (value: string): string => process.platform === 'win32' ? value.toLowerCase() : value;
const copy = <T>(value: T): T => structuredClone(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const timestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function fail(code: string, message: string): never { throw new MemoryStoreError(code, message); }

function validSource(value: unknown): value is MemorySource {
  return record(value) && nonempty(value.sessionId) && nonempty(value.messageId) &&
    typeof value.role === 'string' && roles.has(value.role) && typeof value.quote === 'string' && timestamp(value.createdAt);
}

function validFact(value: unknown): value is MemoryFact {
  if (!record(value) || !nonempty(value.id) || !nonempty(value.key) || typeof value.content !== 'string' ||
      typeof value.kind !== 'string' || !kinds.has(value.kind) || !Array.isArray(value.aliases) || !value.aliases.every(nonempty) ||
      !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 ||
      !Array.isArray(value.sources) || !value.sources.every(validSource) ||
      !timestamp(value.createdAt) || !timestamp(value.updatedAt) || value.updatedAt < value.createdAt) return false;
  if (value.status === 'active') return nonempty(value.content);
  return value.status === 'forgotten' && value.content === '' && value.aliases.length === 0 &&
    value.sources.every(source => source.quote === '');
}

function validateData(value: unknown): MemoryData {
  const invalid = (): never => fail('MEMORY_CORRUPT', 'Invalid managed-memory.json schema; refusing to overwrite memory.');
  if (!record(value) || value.version !== 1 || !Array.isArray(value.entries) || !Array.isArray(value.legacyImports)) return invalid();
  const ids = new Set<string>(); const keys = new Set<string>(); const contents = new Set<string>();
  for (const entry of value.entries) {
    if (!record(entry) || !validFact(entry.fact) || !Array.isArray(entry.history) ||
        !Array.isArray(entry.contentHashes) || !entry.contentHashes.length || !entry.contentHashes.every(validHash)) return invalid();
    const fact = entry.fact;
    if (ids.has(fact.id) || keys.has(keyOf(fact.key)) || entry.history.length !== fact.revision - 1) return invalid();
    ids.add(fact.id); keys.add(keyOf(fact.key));
    if (fact.status === 'active') {
      if (contents.has(fact.content) || !entry.contentHashes.includes(digest(fact.content))) return invalid();
      contents.add(fact.content);
    }
    for (let index = 0; index < entry.history.length; index++) {
      const prior: unknown = entry.history[index];
      if (!validFact(prior) || prior.id !== fact.id || prior.revision !== index + 1 ||
          (fact.status === 'forgotten' && prior.status !== 'forgotten')) return invalid();
    }
  }
  for (const item of value.legacyImports) {
    if (!record(item) || !nonempty(item.file) || path.basename(item.file) !== item.file || !validHash(item.hash) ||
        !Array.isArray(item.chunks) || !item.chunks.every(validHash)) return invalid();
  }
  return value as unknown as MemoryData;
}

function unique(values: string[]): string[] { return [...new Set(values.map(value => value.trim()).filter(Boolean))]; }

function mergeSources(current: MemorySource[], additions: MemorySource[]): MemorySource[] {
  const result = current.map(source => ({ ...source }));
  const identity = (source: MemorySource): string => JSON.stringify([
    source.sessionId, source.messageId, source.role, source.quote, source.createdAt,
  ]);
  const seen = new Set(result.map(identity));
  for (const source of additions) {
    const id = identity(source);
    if (!seen.has(id)) { result.push({ ...source }); seen.add(id); }
  }
  return result;
}

function validateInput(input: MemoryInput): MemoryInput {
  if (!record(input) || !nonempty(input.content)) fail('MEMORY_INPUT', 'Memory content must be nonempty.');
  if (input.key !== undefined && !nonempty(input.key)) fail('MEMORY_INPUT', 'Memory key must be nonempty.');
  if (input.replacesId !== undefined && !nonempty(input.replacesId)) fail('MEMORY_INPUT', 'replacesId must be nonempty.');
  if (input.kind !== undefined && !kinds.has(input.kind)) fail('MEMORY_INPUT', 'Invalid memory kind.');
  if (input.aliases !== undefined && (!Array.isArray(input.aliases) || !input.aliases.every(nonempty))) fail('MEMORY_INPUT', 'Invalid memory aliases.');
  if (input.sources !== undefined && (!Array.isArray(input.sources) || !input.sources.every(validSource))) fail('MEMORY_SOURCE', 'Invalid memory source; assistant sources are not evidence.');
  if (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)) fail('MEMORY_INPUT', 'expectedRevision must be a nonnegative integer.');
  if (input.automatic !== undefined && typeof input.automatic !== 'boolean') fail('MEMORY_INPUT', 'automatic must be a boolean.');
  if (input.automatic && !input.sources?.some(source => (source.role === 'user' || source.role === 'tool') && nonempty(source.quote))) {
    fail('MEMORY_SOURCE', 'Automatic memory requires at least one user or tool source with a nonempty quote.');
  }
  return { ...copy(input), content: input.content.trim(), key: input.key?.trim(), aliases: unique(input.aliases || []) };
}

function checkRevision(fact: MemoryFact, expected: number | undefined, required: boolean): void {
  if ((required && expected === undefined) || (expected !== undefined && expected !== fact.revision)) {
    fail('MEMORY_REVISION_CONFLICT', `Memory ${fact.id} requires expectedRevision ${fact.revision}; received ${expected ?? 'none'}.`);
  }
}

function checkAutomaticReplay(data: MemoryData, input: MemoryInput): void {
  if (!input.automatic) return;
  const hash = digest(input.content);
  for (const entry of data.entries) {
    if (!entry.contentHashes.includes(hash)) continue;
    if (entry.fact.status === 'forgotten') fail('MEMORY_FORGOTTEN', `Memory ${entry.fact.id} was forgotten; automatic input cannot recreate its content under another key.`);
    if (!contentHashes(entry.fact.content).includes(hash)) fail('MEMORY_OBSOLETE', `Memory ${entry.fact.id} superseded this content; automatic input cannot replay it under another key.`);
  }
}

function upsertData(data: MemoryData, input: MemoryInput): MemoryUpsertResult {
  const key = input.key || `content:${digest(input.content)}`;
  const keyed = data.entries.find(entry => keyOf(entry.fact.key) === keyOf(key));
  if (input.automatic && keyed?.fact.status === 'forgotten') fail('MEMORY_FORGOTTEN', `Memory key ${key} was forgotten; automatic input cannot restore it.`);
  const exact = data.entries.find(entry => entry.fact.status === 'active' && entry.fact.content === input.content);
  const entry = input.replacesId ? data.entries.find(item => item.fact.id === input.replacesId) : keyed || exact;
  if (input.replacesId && !entry) fail('MEMORY_NOT_FOUND', `Memory ${input.replacesId} does not exist.`);
  if (!entry) {
    if (input.expectedRevision !== undefined && input.expectedRevision !== 0) fail('MEMORY_REVISION_CONFLICT', 'Cannot update a memory that does not exist.');
    checkAutomaticReplay(data, input);
    const now = Date.now();
    const fact: MemoryFact = {
      id: randomUUID(), key, content: input.content, kind: input.kind || 'fact', aliases: input.aliases || [],
      revision: 1, status: 'active', sources: mergeSources([], input.sources || []), createdAt: now, updatedAt: now,
    };
    data.entries.push({ fact, history: [], contentHashes: contentHashes(fact.content) });
    return { fact: copy(fact), created: true, changed: true };
  }
  const current = entry.fact;
  if (input.automatic && current.status === 'forgotten') fail('MEMORY_FORGOTTEN', `Memory ${current.id} was forgotten; automatic input cannot restore it.`);
  const replacedContent = current.content !== input.content || current.status !== 'active';
  const changedContent = replacedContent || (input.kind !== undefined && input.kind !== current.kind);
  checkRevision(current, input.expectedRevision, changedContent || input.replacesId !== undefined);
  if (input.automatic && changedContent) {
    const incomingAt = Math.max(...(input.sources || []).filter(source => (source.role === 'user' || source.role === 'tool') && nonempty(source.quote)).map(source => source.createdAt));
    const currentAt = current.sources.length ? Math.max(...current.sources.map(source => source.createdAt)) : current.updatedAt;
    if (incomingAt < currentAt) fail('MEMORY_STALE_SOURCE', `Memory ${current.id} has newer evidence (${currentAt}); source time ${incomingAt} cannot overwrite it.`);
  }
  checkAutomaticReplay(data, input);
  if (exact && exact !== entry) fail('MEMORY_DUPLICATE_CONTENT', `Content already belongs to memory ${exact.fact.id}.`);
  const nextKey = input.replacesId && input.key ? key : current.key;
  if (keyed && keyed !== entry && keyOf(nextKey) === keyOf(keyed.fact.key)) fail('MEMORY_KEY_CONFLICT', `Memory key ${nextKey} already exists.`);
  const aliases = unique([...current.aliases, ...(input.aliases || []), ...(key !== current.key && !input.replacesId && input.key ? [input.key] : [])]);
  const sources = mergeSources(replacedContent ? [] : current.sources, input.sources || []);
  if (!changedContent && nextKey === current.key && JSON.stringify(aliases) === JSON.stringify(current.aliases) && JSON.stringify(sources) === JSON.stringify(current.sources)) {
    return { fact: copy(current), created: false, changed: false };
  }
  entry.history.push(copy(current));
  entry.fact = {
    ...current, key: nextKey, content: input.content, kind: input.kind || current.kind, aliases, sources,
    revision: current.revision + 1, status: 'active', updatedAt: Math.max(Date.now(), current.updatedAt),
  };
  entry.contentHashes = [...new Set([...entry.contentHashes, ...contentHashes(input.content)])];
  return { fact: copy(entry.fact), created: false, changed: true };
}

/** Preserve paragraphs, individual list entries and fenced examples as separate notes. */
function legacyChunks(markdown: string): string[] {
  const chunks: string[] = []; let lines: string[] = []; let fence: string | undefined;
  const flush = (): void => { const chunk = lines.join('').trim(); if (chunk) chunks.push(chunk); lines = []; };
  for (const rawLine of markdown.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) || []) {
    const line = rawLine.replace(/[\r\n]+$/, '');
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
      lines.push(rawLine); continue;
    }
    if (!fence && (/^\s{0,3}#{1,6}\s/.test(line) || /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line))) { flush(); continue; }
    if (!fence && !line.trim()) { flush(); continue; }
    if (!fence && /^(?:[-*+]|\d+[.)])\s+/.test(line)) flush();
    lines.push(rawLine);
  }
  flush(); return chunks;
}

function contentHashes(content: string): string[] {
  return [...new Set([digest(content), ...legacyChunks(content).map(digest)])];
}

function terms(text: string): Set<string> {
  const normalized = text.normalize('NFKC').toLowerCase();
  const result = new Set(normalized.match(/[\p{L}\p{N}_]+(?:[.:'~@+\\/-][\p{L}\p{N}_]+)*/gu) || []);
  for (const word of normalized.match(/[\p{L}\p{N}_]+(?:[-'][\p{L}\p{N}_]+)*/gu) || []) result.add(word);
  for (const match of normalized.matchAll(/[\p{Script=Han}]+/gu)) {
    const characters = Array.from(match[0]);
    // Overlapping fragments also match a keyword embedded in an unsegmented question.
    for (const size of [2, 3]) for (let index = 0; index + size <= characters.length; index++) result.add(characters.slice(index, index + size).join(''));
    if (characters.length === 1) result.add(characters[0]);
  }
  return result;
}

/** Single-user facts. Every operation reads disk; the root-wide queue covers read/modify/write. */
export class ManagedMemoryStore {
  private readonly root: string;
  private readonly sandbox = new PathSandbox();
  private canonicalRoot?: string;

  constructor(root: string) { this.root = path.resolve(root); }

  private verifyRoot(): string {
    fs.mkdirSync(this.root, { recursive: true });
    const stat = fs.lstatSync(this.root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('MEMORY_PATH', 'Memory directory must not be a symbolic link or junction.');
    // Internal storage owns this directory; user-facing tool path policies do not apply.
    const root = this.sandbox.resolveSync(this.root, { workspaceDir: path.dirname(this.root), permissionMode: 'full' }).path;
    if (this.canonicalRoot && samePath(root) !== samePath(this.canonicalRoot)) fail('MEMORY_PATH', 'Memory directory identity changed after initialization.');
    this.canonicalRoot ||= root;
    return root;
  }

  private file(root: string, name: string): { path: string; exists: boolean } {
    const candidate = path.join(root, name);
    let exists = true;
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) fail('MEMORY_PATH', `Memory file must be a regular file, not a symbolic link: ${name}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    return { path: this.sandbox.resolveSync(candidate, { workspaceDir: root, allowMissing: !exists, permissionMode: 'full' }).path, exists };
  }

  private load(root = this.verifyRoot()): MemoryData {
    const primary = this.file(root, 'managed-memory.json');
    const backup = this.file(root, 'managed-memory.json.bak');
    if (!primary.exists) {
      if (backup.exists) fail('MEMORY_CORRUPT', 'managed-memory.json is missing but a backup exists; refusing to reset memory.');
      return { version: 1, entries: [], legacyImports: [] };
    }
    // JsonStore's fallback is intentionally bypassed on reads: stale recovery can undo a correction or forgetting.
    let parsed: unknown;
    try { parsed = JSON.parse(stripBom(fs.readFileSync(primary.path, 'utf8'))); }
    catch (error) { fail('MEMORY_CORRUPT', `Cannot read managed-memory.json; refusing to overwrite memory: ${(error as Error).message}`); }
    return validateData(parsed);
  }

  private save(root: string, data: MemoryData, purgeBackup = false): void {
    if (samePath(this.verifyRoot()) !== samePath(root)) fail('MEMORY_PATH', 'Memory directory changed during write.');
    const target = this.file(root, 'managed-memory.json');
    this.file(root, 'managed-memory.json.bak');
    const store = new JsonStore<MemoryData>(target.path, () => fail('MEMORY_CORRUPT', 'Cannot recover managed memory.'));
    store.saveSync(data);
    // Refresh the last-known-good copy too, so forgetting does not leave its text in .bak.
    if (purgeBackup) store.saveSync(data);
  }

  private async mutate<T>(action: (data: MemoryData, root: string) => T): Promise<T> {
    const root = this.verifyRoot(); const key = samePath(root);
    const previous = writes.get(key) || Promise.resolve();
    const run = previous.then(() => {
      if (samePath(this.verifyRoot()) !== key) fail('MEMORY_PATH', 'Memory directory changed before write.');
      return action(this.load(root), root);
    });
    const tail = run.then(() => undefined, () => undefined);
    writes.set(key, tail);
    try { return await run; }
    finally { if (writes.get(key) === tail) writes.delete(key); }
  }

  async initialize(): Promise<void> { this.load(); }

  async upsert(input: MemoryInput): Promise<MemoryUpsertResult> {
    const [result] = await this.upsertBatch([input]);
    return result;
  }

  async upsertBatch(inputs: MemoryInput[], options: { ignoreAutomaticReplay?: boolean } = {}): Promise<MemoryUpsertResult[]> {
    const snapshot = copy(inputs);
    const ignoreAutomaticReplay = options.ignoreAutomaticReplay === true;
    return this.mutate((data, root) => {
      if (!Array.isArray(snapshot)) fail('MEMORY_INPUT', 'Memory batch must be an array.');
      const validated = snapshot.map(validateInput);
      // The loaded draft is discarded on any error; neither primary nor backup changes.
      const results: MemoryUpsertResult[] = [];
      for (const input of validated) {
        try {
          if (ignoreAutomaticReplay) checkAutomaticReplay(data, input);
          results.push(upsertData(data, input));
        } catch (error) {
          // Replay refusals occur before mutation. Other failures still abort the entire draft.
          if (ignoreAutomaticReplay && input.automatic && error instanceof MemoryStoreError &&
              (error.code === 'MEMORY_OBSOLETE' || error.code === 'MEMORY_FORGOTTEN')) continue;
          throw error;
        }
      }
      if (results.some(result => result.changed)) this.save(root, data);
      return results;
    });
  }

  async forget(id: string, expectedRevision?: number): Promise<MemoryFact> {
    return this.mutate((data, root) => {
      const entry = data.entries.find(item => item.fact.id === id);
      if (!entry) fail('MEMORY_NOT_FOUND', `Memory ${id} does not exist.`);
      checkRevision(entry.fact, expectedRevision, false);
      if (entry.fact.status === 'forgotten') return copy(entry.fact);
      const redact = (fact: MemoryFact): MemoryFact => ({
        ...fact, status: 'forgotten', content: '', aliases: [], sources: fact.sources.map(source => ({ ...source, quote: '' })),
      });
      entry.history = [...entry.history, entry.fact].map(redact);
      entry.fact = { ...redact(entry.fact), revision: entry.fact.revision + 1, updatedAt: Math.max(Date.now(), entry.fact.updatedAt) };
      this.save(root, data, true);
      return copy(entry.fact);
    });
  }

  list(includeForgotten = false): MemoryFact[] {
    return this.load().entries.map(entry => entry.fact).filter(fact => includeForgotten || fact.status === 'active');
  }

  get(id: string): MemoryFact | undefined { return this.load().entries.find(entry => entry.fact.id === id)?.fact; }

  revisions(id: string): MemoryFact[] {
    const entry = this.load().entries.find(item => item.fact.id === id);
    return entry ? [...entry.history, entry.fact] : [];
  }

  async search(query: string, options: { limit?: number } = {}): Promise<Array<{ fact: MemoryFact; score: number }>> {
    if (typeof query !== 'string') fail('MEMORY_INPUT', 'Search query must be a string.');
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 0)) fail('MEMORY_INPUT', 'Search limit must be a nonnegative integer.');
    const queryTerms = terms(query);
    const results = this.list().map(fact => {
      const fields = [{ text: fact.content, weight: 1 }, { text: fact.key, weight: 2 }, ...fact.aliases.map(text => ({ text, weight: 2 }))];
      let score = 0;
      for (const field of fields) {
        const fieldTerms = terms(field.text);
        for (const term of queryTerms) if (fieldTerms.has(term)) score += field.weight * Array.from(term).length;
      }
      return { fact, score };
    }).filter(result => query.trim() === '' || result.score > 0)
      .sort((a, b) => b.score - a.score || b.fact.updatedAt - a.fact.updatedAt || a.fact.id.localeCompare(b.fact.id));
    return options.limit === undefined ? results : results.slice(0, options.limit);
  }

  async importLegacy(): Promise<number> {
    return this.mutate((data, root) => {
      let imported = 0; let changed = false;
      const managed = new Set(data.entries.flatMap(entry => entry.contentHashes));
      const names = fs.readdirSync(root).filter(name => /\.md$/i.test(name) && name.toLowerCase() !== 'soul.md').sort();
      for (const name of names) {
        const file = this.file(root, name);
        const text = fs.readFileSync(file.path, 'utf8'); const hash = digest(text);
        if (data.legacyImports.some(item => item.file === name && item.hash === hash)) continue;
        const known = new Set(data.legacyImports.filter(item => item.file === name).flatMap(item => item.chunks));
        const chunks = legacyChunks(stripBom(text)); const createdAt = fs.statSync(file.path).mtimeMs;
        for (let index = 0; index < chunks.length; index++) {
          const content = chunks[index]; const chunkHash = digest(content);
          // Daily compatibility logs can contain exported current, obsolete and forgotten facts.
          if (known.has(chunkHash) || managed.has(chunkHash)) continue;
          const key = `content:${chunkHash}`;
          const existing = data.entries.find(entry => keyOf(entry.fact.key) === keyOf(key));
          // An edited legacy file must not replay a fact the user corrected or forgot.
          if (existing && (existing.fact.status === 'forgotten' || existing.fact.content !== content)) continue;
          const result = upsertData(data, {
            content, key, aliases: [], sources: [{ sessionId: `legacy:${name}`, messageId: `${name}:${hash}:${index + 1}`, role: 'legacy', quote: content, createdAt }],
          });
          if (result.created) imported++;
          for (const hash of contentHashes(content)) managed.add(hash);
        }
        data.legacyImports.push({ file: name, hash, chunks: chunks.map(digest) });
        changed = true;
      }
      if (changed) this.save(root, data);
      return imported;
    });
  }
}

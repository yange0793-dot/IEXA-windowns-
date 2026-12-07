// =============================================================================
// iExA PC - Local code search tools (grep / glob)
//
// Both tools are read-only and share one bounded walker:
//   - never follows symlinks/junctions
//   - skips dependency/build output directories
//   - honours the workspace-root .gitignore (basic patterns, no nested files)
//   - bounds files (5000), directories (5000), entries (50000), depth (64)
//   - bounds per-file size (1 MiB) and uses file_read's text encoding detection
//   - stops as soon as the caller's result limit is reached
// =============================================================================

import { constants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isMainThread, Worker } from 'worker_threads';
import { ToolExecutionResult } from '../providers/types';
import { PathPolicy, PathSandbox } from '../security/PathSandbox';
import { decodeText } from './ToolExecutors';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const MAX_DIRECTORIES = 5000;
const MAX_ENTRIES = 50_000;
const MAX_DEPTH = 64;
const MAX_GREP_RESULTS = 500;
const MAX_GLOB_RESULTS = 1000;
const CONCURRENCY = 8;
const SEARCH_TIMEOUT_MS = 120_000;

const SKIP_DIRECTORIES = new Set([
  '.git', 'node_modules', 'dist', 'build', 'coverage', '__pycache__', 'venv',
  '.venv', '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', 'out',
  'target', 'vendor', '.gradle', '.idea', '.vs',
]);

const SKIP_FILE_PATTERNS = [
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i,
];

export interface GrepOptions {
  pattern: string;
  path?: string;
  glob?: string;
  ignore_case?: boolean;
  fixed_strings?: boolean;
  context_lines?: number;
  max_results?: number;
}

export interface GlobOptions {
  pattern: string;
  path?: string;
  limit?: number;
}

export interface SearchWorkerRequest {
  operation: 'grep' | 'glob';
  args: Record<string, unknown>;
  workspaceDir: string;
  policy: Omit<PathPolicy, 'workspaceDir'>;
}

const TRUNCATION_REASONS = {
  file_limit: 'file scan limit (5000)',
  directory_limit: 'directory scan limit (5000)',
  entry_limit: 'directory entry limit (50000)',
  depth_limit: 'directory depth limit (64)',
  unreadable_directory: 'one or more directories could not be read',
  result_limit: 'result limit',
};
interface WalkState { reasons: Set<keyof typeof TRUNCATION_REASONS> }
function searchMetadata(state: WalkState): Record<string, unknown> {
  return { truncated: state.reasons.size > 0, truncationReasons: [...state.reasons] };
}
function truncationNotice(tool: string, state: WalkState): string {
  const reasons = [...state.reasons].filter(reason => reason !== 'result_limit');
  return reasons.length ? `\n[${tool}: truncated; ${reasons.map(reason => TRUNCATION_REASONS[reason]).join('; ')}. Unscanned files may contain matches; narrow the search path.]` : '';
}

/** Convert a glob (supports **, *, ?, {a,b}) into an anchored RegExp over '/' paths. */
export function globToRegExp(glob: string, ignoreCase = false): RegExp {
  const source = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '';
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '*') {
      if (source[index + 1] === '*') {
        if (source[index + 2] === '/') { out += '(?:.*/)?'; index += 2; }
        else { out += '.*'; index += 1; }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (char === '?') { out += '[^/]'; continue; }
    if (char === '{') {
      let end = index + 1;
      let depth = 1;
      for (; end < source.length; end++) {
        if (source[end] === '{') depth++;
        if (source[end] === '}' && --depth === 0) break;
      }
      if (end > index) {
        if (end < source.length) {
          const alternatives: string[] = [];
          let start = index + 1;
          let nesting = 0;
          for (let cursor = start; cursor <= end; cursor++) {
            if (source[cursor] === '{') nesting++;
            if (source[cursor] === '}' && cursor < end) nesting--;
            if (cursor === end || (source[cursor] === ',' && nesting === 0)) {
              alternatives.push(globToRegExp(source.slice(start, cursor)).source.slice(1, -1));
              start = cursor + 1;
            }
          }
          out += `(?:${alternatives.join('|')})`;
          index = end;
          continue;
        }
      }
    }
    if (char === '[') {
      const end = source.indexOf(']', index + 1);
      if (end > index + 1) {
        const body = source.slice(index + 1, end).replace(/^!/, '^');
        if (!body.includes('/')) {
          try { new RegExp(`[${body}]`); out += `(?!/)[${body}]`; index = end; continue; }
          catch { /* An invalid class is matched literally. */ }
        }
      }
    }
    out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, ignoreCase ? 'i' : '');
}

type IgnoreMatcher = (relative: string, isDirectory: boolean) => boolean;

/**
 * Parse the workspace-root .gitignore. Nested .gitignore files are intentionally
 * not read (documented); negation and directory-only rules are supported.
 */
export async function loadGitignore(root: string, policy?: PathPolicy): Promise<IgnoreMatcher> {
  const rules: Array<{ re: RegExp; negate: boolean; directoryOnly: boolean }> = [];
  let text = '';
  try {
    const file = path.join(root, '.gitignore');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return () => false;
    if (policy) await new PathSandbox().resolve(file, { ...policy, writable: false });
    text = await fs.readFile(file, 'utf8');
  }
  catch { return () => false; }

  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    let directoryOnly = false;
    if (line.endsWith('/')) { directoryOnly = true; line = line.slice(0, -1); }
    const anchored = line.startsWith('/');
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const body = globToRegExp(line).source.replace(/^\^/, '').replace(/\$$/, '');
    const prefix = (anchored || line.includes('/')) ? '^' : '(?:^|.*/)';
    try { rules.push({ re: new RegExp(`${prefix}${body}$`), negate, directoryOnly }); }
    catch { /* Unparseable pattern: ignore it rather than failing the search. */ }
  }
  return (relative, isDirectory) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.directoryOnly && !isDirectory) continue;
      if (rule.re.test(relative)) ignored = !rule.negate;
    }
    return ignored;
  };
}

interface WalkEntry { absolute: string; relative: string; mtimeMs: number }

async function* walkFiles(searchRoot: string, base: string, policy: PathPolicy, signal: AbortSignal, ignore: IgnoreMatcher, state: WalkState): AsyncGenerator<WalkEntry> {
  const pending: Array<{ directory: string; depth: number }> = [{ directory: searchRoot, depth: 0 }];
  const sandbox = new PathSandbox();
  let directories = 1;
  let files = 0;
  let entries = 0;

  while (pending.length) {
    signal.throwIfAborted();
    const { directory, depth } = pending.pop()!;
    let handle;
    try {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const resolved = await sandbox.resolve(directory, policy);
      handle = await fs.opendir(resolved.path);
    } catch { state.reasons.add('unreadable_directory'); continue; }
    try {
      for (;;) {
        signal.throwIfAborted();
        const entry = await handle.read();
        if (!entry) break;
        if (entries >= MAX_ENTRIES) { state.reasons.add('entry_limit'); return; }
        entries++;
        if (entry.isSymbolicLink()) continue;
        // Recursive discovery excludes application records, including its own
        // audit query. Explicit full-access targets still pass through PathSandbox.
        if (/^\.iexa-/i.test(entry.name)) continue;
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(base, absolute).split(path.sep).join('/');
        if (entry.isDirectory()) {
          if (SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue;
          if (ignore(relative, true)) continue;
          if (depth >= MAX_DEPTH) { state.reasons.add('depth_limit'); continue; }
          if (directories >= MAX_DIRECTORIES) { state.reasons.add('directory_limit'); continue; }
          pending.push({ directory: absolute, depth: depth + 1 });
          directories++;
        } else if (entry.isFile()) {
          if (SKIP_FILE_PATTERNS.some(pattern => pattern.test(entry.name))) continue;
          if (ignore(relative, false)) continue;
          if (files >= MAX_FILES) { state.reasons.add('file_limit'); return; }
          files++;
          let mtimeMs = 0;
          try {
            await sandbox.resolve(absolute, policy);
            const stat = await fs.lstat(absolute);
            if (!stat.isFile() || stat.isSymbolicLink()) continue;
            mtimeMs = stat.mtimeMs;
          } catch { continue; }
          yield { absolute, relative, mtimeMs };
        }
      }
    } finally { try { await handle.close(); } catch { /* already closed */ } }
  }
}

/** Read bounded text with the same UTF-8/UTF-16/GB18030 decoding as file tools. */
async function readTextFile(absolute: string, policy: PathPolicy): Promise<string | undefined> {
  try {
    const before = await fs.lstat(absolute);
    if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_FILE_BYTES) return undefined;
    const sandbox = new PathSandbox();
    await sandbox.resolve(absolute, policy);
    const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      await sandbox.resolve(absolute, policy);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
      const buffer = Buffer.alloc(stat.size);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const content = buffer.subarray(0, length);
      return decodeText(content)?.text;
    } finally { await handle.close(); }
  } catch { return undefined; }
}

function splitLines(text: string): string[] {
  return text.split('\n').map((line) => line.replace(/\r$/, ''));
}

export class SearchTools {
  private readonly sandbox = new PathSandbox();

  private runWorker(request: SearchWorkerRequest, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const interrupted = (timedOut: boolean): ToolExecutionResult => ({
      output: timedOut ? 'Search timed out before completion.' : 'Search cancelled before completion.',
      success: false, timedOut, cancelled: !timedOut, executionStatus: timedOut ? 'timed_out' : 'cancelled',
      metadata: { truncated: true, truncationReasons: [timedOut ? 'timeout' : 'cancelled'] },
    });
    if (signal?.aborted) return Promise.resolve(interrupted(false));
    return new Promise(resolve => {
      let worker: Worker;
      try { worker = new Worker(path.join(__dirname, 'SearchWorker.js'), { workerData: request }); }
      catch (error) { resolve({ output: `Search worker failed: ${(error as Error).message}`, success: false }); return; }
      let settled = false;
      const finish = (result: ToolExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        // RegExp.exec cannot observe AbortSignal. Termination interrupts the
        // isolate itself, including regexes produced by glob and ignore rules.
        void worker.terminate().then(() => resolve(result), error => resolve({
          output: `Search worker cleanup failed: ${error.message}`, success: false,
        }));
      };
      const abort = () => finish(interrupted(false));
      const timer = setTimeout(() => finish(interrupted(true)), SEARCH_TIMEOUT_MS);
      worker.once('message', (result: ToolExecutionResult) => finish(result));
      worker.once('error', error => finish({ output: `Search worker failed: ${error.message}`, success: false }));
      worker.once('exit', code => {
        if (!settled) finish({ output: `Search worker exited without a result (code ${code}).`, success: false });
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  private pathBase(root: string, workspaceDir: string, isFile: boolean): string {
    const relative = path.relative(workspaceDir, root);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      ? (isFile ? path.dirname(root) : root) : workspaceDir;
  }

  private async resolveRoot(input: string | undefined, workspaceDir: string, policy: Omit<PathPolicy, 'workspaceDir'>): Promise<string> {
    const resolved = await this.sandbox.resolve(input && input.trim() ? input : '.', { ...policy, workspaceDir, writable: false });
    return resolved.path;
  }

  async grep(args: Record<string, unknown>, workspaceDir: string, policy: Omit<PathPolicy, 'workspaceDir'>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (isMainThread) return this.runWorker({ operation: 'grep', args, workspaceDir, policy }, signal);
    const pattern = String(args.pattern ?? '');
    if (!pattern) return { output: 'Error: pattern is required.', success: false };
    if (pattern.length > 4096) return { output: 'Error: pattern is too long (max 4096 characters).', success: false };

    const fixed = args.fixed_strings === true;
    const ignoreCase = args.ignore_case === true;
    const contextLines = Math.max(0, Math.min(3, Number(args.context_lines) || 0));
    const requested = Number(args.max_results);
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_GREP_RESULTS, Math.floor(requested))) : 100;

    let matcher: (line: string) => number;
    if (fixed) {
      const needle = ignoreCase ? pattern.toLowerCase() : pattern;
      matcher = (line) => (ignoreCase ? line.toLowerCase() : line).indexOf(needle);
    } else {
      let regex: RegExp;
      try { regex = new RegExp(pattern, ignoreCase ? 'i' : ''); }
      catch (error) { return { output: `Error: invalid regular expression: ${(error as Error).message}`, success: false }; }
      matcher = (line) => { const match = regex.exec(line); return match ? match.index : -1; };
    }

    const rawGlob = typeof args.glob === 'string' && args.glob.trim() ? args.glob.trim() : undefined;
    const fileFilter = rawGlob ? globToRegExp(rawGlob, ignoreCase) : undefined;
    const basenameFilter = rawGlob !== undefined && !rawGlob.includes('/');
    let root: string;
    try { root = await this.resolveRoot(typeof args.path === 'string' ? args.path : undefined, workspaceDir, policy); }
    catch (error) { return { output: (error as Error).message || 'Invalid search path.', success: false }; }

    let targetIsFile = false;
    try { targetIsFile = (await fs.lstat(root)).isFile(); } catch { /* handled below */ }
    const base = this.pathBase(root, workspaceDir, targetIsFile);
    const external = base !== workspaceDir;

    const startedAt = Date.now();
    const matches: Array<{ relative: string; line: number; text: string; before: string[]; after: string[] }> = [];
    let scanned = 0;
    let skippedBinary = 0;
    let truncated = false;
    const state: WalkState = { reasons: new Set() };
    const pathPolicy: PathPolicy = { ...policy, workspaceDir, writable: false };

    const consider = async (absolute: string, relative: string): Promise<void> => {
      if (matches.length >= limit) { truncated = true; return; }
      if (fileFilter) {
        const subject = basenameFilter ? (relative.split('/').pop() || relative) : relative;
        if (!fileFilter.test(subject)) return;
      }
      const text = await readTextFile(absolute, pathPolicy);
      if (text === undefined) { skippedBinary++; return; }
      scanned++;
      const lines = splitLines(text);
      for (let index = 0; index < lines.length; index++) {
        if (matcher(lines[index]) < 0) continue;
        if (matches.length >= limit) { truncated = true; return; }
        matches.push({
          relative: external ? absolute : relative,
          line: index + 1,
          text: lines[index],
          before: contextLines ? lines.slice(Math.max(0, index - contextLines), index) : [],
          after: contextLines ? lines.slice(index + 1, index + 1 + contextLines) : [],
        });
        if (matches.length >= limit) { truncated = true; return; }
      }
    };

    const combined = signal || new AbortController().signal;
    if (targetIsFile) {
      const singleRelative = path.relative(base, root).split(path.sep).join('/') || path.basename(root);
      await consider(root, singleRelative);
    } else {
      const ignore = await loadGitignore(base, pathPolicy);
      const batch: Array<Promise<void>> = [];
      for await (const entry of walkFiles(root, base, pathPolicy, combined, ignore, state)) {
        batch.push(consider(entry.absolute, entry.relative));
        if (batch.length >= CONCURRENCY) { await Promise.all(batch); batch.length = 0; }
        if (matches.length >= limit) { truncated = true; break; }
      }
      await Promise.all(batch);
    }
    if (truncated) state.reasons.add('result_limit');

    if (!matches.length) {
      return { output: `No matches for ${fixed ? 'text' : 'pattern'} ${JSON.stringify(pattern)} (${scanned} files scanned${skippedBinary ? `, ${skippedBinary} binary/oversized skipped` : ''}).${truncationNotice('grep', state)}`, success: true, metadata: { ...searchMetadata(state), skippedFiles: skippedBinary } };
    }

    matches.sort((a, b) => a.relative.localeCompare(b.relative) || a.line - b.line);
    const lines: string[] = [];
    let previousRelative = '';
    for (const match of matches) {
      if (contextLines && previousRelative && previousRelative !== match.relative) lines.push('--');
      previousRelative = match.relative;
      match.before.forEach((text, offset) => lines.push(`${match.relative}-${match.line - match.before.length + offset}- ${text}`));
      lines.push(`${match.relative}:${match.line}: ${match.text}`);
      match.after.forEach((text, offset) => lines.push(`${match.relative}-${match.line + 1 + offset}- ${text}`));
    }
    if (truncated) lines.push(`[grep: stopped at ${matches.length} matches; narrow pattern or path for the rest]`);
    lines.push(`[grep: ${matches.length} match(es) in ${scanned} file(s), ${Date.now() - startedAt}ms${skippedBinary ? `, ${skippedBinary} binary/oversized skipped` : ''}]`);
    return { output: lines.join('\n') + truncationNotice('grep', state), success: true, metadata: { ...searchMetadata(state), skippedFiles: skippedBinary } };
  }

  async glob(args: Record<string, unknown>, workspaceDir: string, policy: Omit<PathPolicy, 'workspaceDir'>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (isMainThread) return this.runWorker({ operation: 'glob', args, workspaceDir, policy }, signal);
    const pattern = String(args.pattern ?? '');
    if (!pattern) return { output: 'Error: pattern is required.', success: false };
    if (pattern.length > 512) return { output: 'Error: pattern is too long (max 512 characters).', success: false };

    const requested = Number(args.limit);
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_GLOB_RESULTS, Math.floor(requested))) : 200;
    const matcher = globToRegExp(pattern);
    let root: string;
    try { root = await this.resolveRoot(typeof args.path === 'string' ? args.path : undefined, workspaceDir, policy); }
    catch (error) { return { output: (error as Error).message || 'Invalid search path.', success: false }; }

    let targetIsFile = false;
    try { targetIsFile = (await fs.lstat(root)).isFile(); } catch { /* handled below */ }
    const base = this.pathBase(root, workspaceDir, targetIsFile);
    const external = base !== workspaceDir;

    const startedAt = Date.now();
    const found: WalkEntry[] = [];
    let scanned = 0;
    let truncated = false;
    const state: WalkState = { reasons: new Set() };
    const pathPolicy: PathPolicy = { ...policy, workspaceDir, writable: false };

    if (targetIsFile) {
      const singleRelative = path.relative(base, root).split(path.sep).join('/') || path.basename(root);
      if (matcher.test(singleRelative) || matcher.test(path.basename(root))) {
        found.push({ absolute: root, relative: singleRelative, mtimeMs: 0 });
      }
      scanned = 1;
    } else {
      const ignore = await loadGitignore(base, pathPolicy);
      const combined = signal || new AbortController().signal;
      for await (const entry of walkFiles(root, base, pathPolicy, combined, ignore, state)) {
        scanned++;
        if (matcher.test(entry.relative)) {
          found.push(entry);
          if (found.length >= limit) { truncated = true; break; }
        }
      }
    }
    if (truncated) state.reasons.add('result_limit');

    if (!found.length) return { output: `No files match ${JSON.stringify(pattern)} (${scanned} files scanned).${truncationNotice('glob', state)}`, success: true, metadata: searchMetadata(state) };

    found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relative.localeCompare(b.relative));
    const lines = found.map((entry) => external ? entry.absolute : entry.relative);
    if (truncated) lines.push(`[glob: stopped at ${found.length} files; narrow the pattern for the rest]`);
    lines.push(`[glob: ${found.length} file(s) in ${scanned} scanned, ${Date.now() - startedAt}ms]`);
    return { output: lines.join('\n') + truncationNotice('glob', state), success: true, metadata: searchMetadata(state) };
  }
}

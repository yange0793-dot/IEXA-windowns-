// WebDAV transport: secrets remain device-local; settings use a minimal portable DTO.
import type { WebDAVClient } from 'webdav';
import { boundWebDAVClient } from './sync/BoundedWebDAVClient';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { JsonStore, writeTextAtomic } from './persistence/JsonStore';
import { loadProtectedSettings, saveProtectedSettings, ProtectedSettingsStore } from './security/SecretStore';
import { ConflictResolution, SyncConflictRecord, WebDAVConflictStore } from './sync/WebDAVConflictStore';
import {
  MAX_SYNC_BYTES, assertLocalSyncPath, assertRemoteBasename, mergeSettingsSyncDTO,
  parseBoundedJSON, readLocalSyncText, readRemoteSyncText, remoteEntries,
  remotePathForKey, sanitizeSyncContent, toSettingsSyncDTO,
} from './sync/SyncDataProtection';
export { assertRemoteBasename, mergeSettingsSyncDTO, toSettingsSyncDTO } from './sync/SyncDataProtection';

export interface WebDAVConfig {
  url: string; username: string; password: string; enabled: boolean; autoSync: boolean; lastSync: number;
}
export interface SyncResult { ok: boolean; uploaded: number; downloaded: number; conflicts: SyncConflict[]; error?: string; }
export interface SyncConflict {
  id: string; version: 1; key: string; localPath: string; remotePath: string; remoteCopyPath: string;
  deviceId: string; createdAt: number; updatedAt: number;
}
interface SyncStamp { localMtime: number; remoteMtime: number; localHash?: string; remoteHash?: string; }
interface SyncState { version: 1; files: Record<string, SyncStamp>; }
interface FileSnapshot { mtime: number; content?: string; hash?: string; etag?: string; size?: number; }
/** Optional, explicit dependency injection; production never consults a test-mode env var. */
export interface SyncDependencies {
  settingsStore?: ProtectedSettingsStore;
  clientFactory?: (cfg: WebDAVConfig) => WebDAVClient | Promise<WebDAVClient>;
}
const protectedStore: ProtectedSettingsStore = { loadProtectedSettings, saveProtectedSettings };
let configFile = '';
export function setConfigFile(filePath: string): void { configFile = filePath; }
export function loadConfig(store: ProtectedSettingsStore = protectedStore): WebDAVConfig {
  const empty = { url: '', username: '', password: '', enabled: false, autoSync: false, lastSync: 0 };
  return configFile ? store.loadProtectedSettings(configFile, () => empty) : empty;
}
export function saveConfig(cfg: WebDAVConfig, store: ProtectedSettingsStore = protectedStore): void {
  if (!configFile) throw new Error('WebDAV config path is not configured.');
  store.saveProtectedSettings(configFile, cfg);
}

// TypeScript's CommonJS target rewrites import() into require(). This preserves
// native import at runtime for webdav 5.x (ESM), and also supports 4.x during rollout.
const nativeImport = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>;
async function createWebDAVClient(cfg: WebDAVConfig, deps: SyncDependencies): Promise<WebDAVClient> {
  if (deps.clientFactory) return deps.clientFactory(cfg);
  const endpoint = new URL(cfg.url);
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) throw new Error('Invalid WebDAV endpoint.');
  const module = await nativeImport('webdav');
  const createClient = module.createClient || module.default?.createClient;
  if (typeof createClient !== 'function') throw new Error('WebDAV client module unavailable.');
  return boundWebDAVClient(createClient(endpoint.href, {
    username: cfg.username, password: cfg.password,
    maxContentLength: MAX_SYNC_BYTES, maxBodyLength: MAX_SYNC_BYTES,
  }), module, endpoint.href);
}
export async function testConnection(cfg: WebDAVConfig, deps: SyncDependencies = {}): Promise<{ ok: boolean; error?: string }> {
  try { await remoteEntries(await createWebDAVClient(cfg, deps), '/'); return { ok: true }; }
  catch { return { ok: false, error: 'WebDAV connection failed; check endpoint and credentials locally.' }; }
}

const statePath = (workspace: string) => path.join(workspace, '.iexa-webdav-sync-state.json');
function loadSyncState(workspace: string): SyncState {
  const empty: SyncState = { version: 1, files: Object.create(null) };
  if (!fs.existsSync(statePath(workspace))) return empty;
  const parsed = parseBoundedJSON(readLocalSyncText(statePath(workspace)));
  if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) throw new Error('Invalid sync state.');
  for (const [key, stamp] of Object.entries(parsed.files) as [string, any][]) {
    remotePathForKey(key);
    if (!stamp || !Number.isFinite(stamp.localMtime) || !Number.isFinite(stamp.remoteMtime) || stamp.localMtime < 0 || stamp.remoteMtime < 0) throw new Error('Invalid sync stamp.');
    for (const hash of [stamp.localHash, stamp.remoteHash]) if (hash !== undefined && (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) throw new Error('Invalid sync stamp.');
    empty.files[key] = { localMtime: stamp.localMtime, remoteMtime: stamp.remoteMtime, localHash: stamp.localHash, remoteHash: stamp.remoteHash };
  }
  return empty;
}
function saveSyncState(workspace: string, state: SyncState): void {
  assertLocalSyncPath(statePath(workspace)); assertLocalSyncPath(`${statePath(workspace)}.bak`);
  new JsonStore(statePath(workspace), () => state).saveSync(state);
}
export function hasSyncConflict(previous: SyncStamp | undefined, localMtime: number, remoteMtime: number): boolean {
  return !!previous && localMtime > previous.localMtime + 1 && remoteMtime > previous.remoteMtime + 1;
}

function outgoing(key: string, local: string, store: ProtectedSettingsStore): string {
  assertLocalSyncPath(local);
  if (key === 'settings') return JSON.stringify(toSettingsSyncDTO(store.loadProtectedSettings(local, () => ({}))), null, 2);
  return sanitizeSyncContent(key, readLocalSyncText(local));
}
function incoming(key: string, local: string, text: string, store: ProtectedSettingsStore): void {
  assertLocalSyncPath(local); assertLocalSyncPath(`${local}.bak`);
  const sanitized = sanitizeSyncContent(key, text);
  if (key === 'settings') {
    const current = store.loadProtectedSettings<Record<string, any>>(local, () => ({}));
    store.saveProtectedSettings(local, mergeSettingsSyncDTO(current, parseBoundedJSON(sanitized)));
    return;
  }
  let content = sanitized;
  if (key === 'skills_index') {
    const remote = parseBoundedJSON(content);
    const current = fs.existsSync(local) ? parseBoundedJSON(readLocalSyncText(local)) : { skills: [] };
    for (const skill of remote.skills) {
      const old = current.skills?.find((s: any) => s.id === skill.id);
      skill.enabled = old?.enabled === true;
      skill.systemPrompt = old?.systemPrompt === true;
    }
    content = JSON.stringify(remote, null, 2);
  }
  writeTextAtomic(local, content);
}
const contentHash = (text: string) => createHash('sha256').update(text).digest('hex');
function localSnapshot(key: string, local: string, store: ProtectedSettingsStore): FileSnapshot {
  assertLocalSyncPath(local);
  if (!fs.existsSync(local)) return { mtime: 0 };
  const before = fs.statSync(local);
  const content = outgoing(key, local, store);
  const after = fs.statSync(local);
  if (before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw new Error('Local sync file changed while reading.');
  return { mtime: before.mtimeMs, hash: contentHash(content), content };
}
function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return !!left.mtime === !!right.mtime && left.hash === right.hash;
}
async function remoteSnapshot(client: WebDAVClient, key: string): Promise<FileSnapshot> {
  const remote = remotePathForKey(key);
  const before = await getRemoteMetadata(client, remote);
  if (!before.mtime) return before;
  const content = sanitizeSyncContent(key, await readRemoteSyncText(client, remote));
  const after = await getRemoteMetadata(client, remote);
  if (before.mtime !== after.mtime || before.etag !== after.etag || before.size !== after.size) throw new Error('Remote sync file changed while reading.');
  return { ...before, content, hash: contentHash(content) };
}
function stamp(local: FileSnapshot, remote: FileSnapshot): SyncStamp {
  return { localMtime: local.mtime, remoteMtime: remote.mtime, localHash: local.hash, remoteHash: remote.hash };
}
function changed(current: FileSnapshot, mtime: number, hash?: string): boolean {
  return !!current.mtime !== !!mtime || (hash === undefined ? Math.abs(current.mtime - mtime) > 1 : current.hash !== hash);
}
function preserveRemoteConflict(workspace: string, key: string, local: string, localVersion: FileSnapshot, remoteVersion: FileSnapshot): SyncConflict {
  return new WebDAVConflictStore(workspace).preserve(key, local, remotePathForKey(key),
    remoteVersion.content === undefined ? null : Buffer.from(remoteVersion.content), {
      localMtime: localVersion.mtime, remoteMtime: remoteVersion.mtime,
      localHash: localVersion.hash, remoteHash: remoteVersion.hash, remoteEtag: remoteVersion.etag,
    });
}
function removeLocal(key: string, local: string): void {
  if (!/^(session|memory|skill):/.test(key)) throw new Error('This sync file cannot be deleted remotely.');
  for (const file of [local, `${local}.bak`]) {
    assertLocalSyncPath(file);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
}
function remoteHeaders(snapshot: FileSnapshot): Record<string, string> {
  if (!snapshot.mtime) return { 'If-None-Match': '*' };
  return snapshot.etag ? { 'If-Match': snapshot.etag } : { 'If-Unmodified-Since': new Date(snapshot.mtime).toUTCString() };
}
async function uploadSnapshot(client: WebDAVClient, key: string, local: FileSnapshot, remote: FileSnapshot): Promise<FileSnapshot> {
  const result = await client.putFileContents(remotePathForKey(key), local.content!, {
    overwrite: true, headers: remoteHeaders(remote), signal: AbortSignal.timeout(30_000),
  });
  if (result === false) throw new Error('Remote sync file changed before upload.');
  const confirmed = await remoteSnapshot(client, key);
  // A later remote edit is still dirty even if it shares the upload's mtime.
  return { ...confirmed, mtime: confirmed.mtime || remote.mtime || 1, hash: local.hash };
}
async function removeRemote(client: WebDAVClient, key: string, remote: FileSnapshot): Promise<FileSnapshot> {
  await client.deleteFile(remotePathForKey(key), { headers: remoteHeaders(remote), signal: AbortSignal.timeout(30_000) });
  if ((await getRemoteMetadata(client, remotePathForKey(key))).mtime) throw new Error('Remote sync deletion was not confirmed.');
  return { mtime: 0 };
}
export function listSyncConflicts(workspace: string, includeResolved = false): SyncConflictRecord[] {
  return new WebDAVConflictStore(workspace).list(includeResolved);
}
export interface SyncConflictPreview { conflict: SyncConflictRecord; mergeable: boolean; localContent?: string; remoteContent?: string; }
export function previewSyncConflict(workspace: string, id: string): SyncConflictPreview | null {
  const conflict = new WebDAVConflictStore(workspace).get(id);
  if (!conflict || conflict.status !== 'pending') return null;
  // No local settings hydration or plaintext/reference disclosure in conflict UI.
  const mergeable = !conflict.localDeleted && !conflict.remoteDeleted && conflict.key.startsWith('session:') && fs.existsSync(conflict.localPath) &&
    fs.existsSync(conflict.remoteCopyPath) && fs.statSync(conflict.localPath).size <= 1_000_000 && fs.statSync(conflict.remoteCopyPath).size <= 1_000_000;
  if (!mergeable) return { conflict, mergeable: false };
  return { conflict, mergeable: true,
    localContent: sanitizeSyncContent(conflict.key, readLocalSyncText(conflict.localPath)),
    remoteContent: sanitizeSyncContent(conflict.key, readLocalSyncText(conflict.remoteCopyPath)),
  };
}
export async function resolveSyncConflict(
  cfg: WebDAVConfig, workspace: string, id: string, resolution: ConflictResolution,
  mergedContent?: string, deps: SyncDependencies = {},
): Promise<SyncConflictRecord | null> {
  try {
  if (!['local', 'remote', 'merge'].includes(resolution)) throw new Error('Invalid conflict resolution.');
  const conflicts = new WebDAVConflictStore(workspace);
  const conflict = conflicts.get(id);
  if (!conflict || conflict.status !== 'pending') return null;
  if (resolution === 'merge' && !conflict.key.startsWith('session:')) throw new Error('Only session conflicts accept manual merges.');
  const store = deps.settingsStore || protectedStore;
  const client = await createWebDAVClient(cfg, deps);
  if (conflict.key === 'settings') store.loadProtectedSettings(conflict.localPath, () => ({}));
  const before = localSnapshot(conflict.key, conflict.localPath, store);
  let localVersion: FileSnapshot, remoteVersion: FileSnapshot;
  if (resolution === 'remote') {
    if (conflict.remoteDeleted) {
      removeLocal(conflict.key, conflict.localPath);
      remoteVersion = { mtime: 0 };
    } else {
      const content = sanitizeSyncContent(conflict.key, readLocalSyncText(conflict.remoteCopyPath));
      incoming(conflict.key, conflict.localPath, content, store);
      // Confirm the saved copy, never a newer remote revision we did not adopt.
      remoteVersion = { mtime: conflict.remoteMtime || 1, hash: contentHash(content) };
    }
    localVersion = localSnapshot(conflict.key, conflict.localPath, store);
  } else {
    if (resolution === 'merge' && typeof mergedContent !== 'string') throw new Error('Merged session content is required.');
    const remote = await remoteSnapshot(client, conflict.key);
    const savedHash = conflict.remoteDeleted ? undefined : contentHash(sanitizeSyncContent(conflict.key, readLocalSyncText(conflict.remoteCopyPath)));
    if (conflict.remoteMtime !== undefined && (!!remote.mtime !== !conflict.remoteDeleted || remote.hash !== savedHash)) throw new Error('Remote conflict version changed.');
    if (!sameSnapshot(before, localSnapshot(conflict.key, conflict.localPath, store))) throw new Error('Local conflict version changed.');
    if (resolution === 'local' && !before.mtime) {
      if (!/^(session|memory|skill):/.test(conflict.key)) throw new Error('This sync file cannot be deleted.');
      remoteVersion = remote.mtime ? await removeRemote(client, conflict.key, remote) : remote;
      localVersion = before;
    } else {
      const content = resolution === 'merge' ? sanitizeSyncContent(conflict.key, mergedContent!) : before.content!;
      const selected = { ...before, mtime: before.mtime || 1, content, hash: contentHash(content) };
      remoteVersion = await uploadSnapshot(client, conflict.key, selected, remote);
      // A local save while uploading must survive a merge resolution too.
      if (resolution === 'merge' && sameSnapshot(before, localSnapshot(conflict.key, conflict.localPath, store))) {
        incoming(conflict.key, conflict.localPath, content, store);
        localVersion = localSnapshot(conflict.key, conflict.localPath, store);
      } else localVersion = selected;
    }
  }
  const state = loadSyncState(workspace);
  state.files[conflict.key] = stamp(localVersion, remoteVersion);
  saveSyncState(workspace, state);
  return conflicts.resolve(id, resolution);
  } catch {
    // API routes return error.message, so never forward transport/body/auth errors.
    throw new Error('WebDAV conflict resolution failed; check the local configuration and conflict data.');
  }
}

async function syncManagedFile(client: WebDAVClient, state: SyncState, workspace: string, key: string, local: string, store: ProtectedSettingsStore): Promise<{ uploaded: number; downloaded: number; conflict?: SyncConflict }> {
  assertLocalSyncPath(local);
  // Migrate primary + backup before obtaining mtimes or writing any conflict.
  if (key === 'settings') store.loadProtectedSettings(local, () => ({}));
  const localVersion = localSnapshot(key, local, store);
  const remoteVersion = await remoteSnapshot(client, key);
  const previous = state.files[key];
  const currentLocal = localSnapshot(key, local, store);
  if (!sameSnapshot(localVersion, currentLocal)) {
    if (!previous || changed(remoteVersion, previous.remoteMtime, previous.remoteHash))
      return { uploaded: 0, downloaded: 0, conflict: preserveRemoteConflict(workspace, key, local, currentLocal, remoteVersion) };
    return { uploaded: 0, downloaded: 0 };
  }
  const localChanged = !previous || changed(localVersion, previous.localMtime, previous.localHash);
  const remoteChanged = !previous || changed(remoteVersion, previous.remoteMtime, previous.remoteHash);
  if (sameSnapshot(localVersion, remoteVersion) || (previous && !localChanged && !remoteChanged)) {
    state.files[key] = stamp(localVersion, remoteVersion);
    return { uploaded: 0, downloaded: 0 };
  }
  if (previous && localChanged && remoteChanged)
    return { uploaded: 0, downloaded: 0, conflict: preserveRemoteConflict(workspace, key, local, localVersion, remoteVersion) };
  const deletable = /^(session|memory|skill):/.test(key);
  if (previous && deletable &&
      ((!localVersion.mtime && previous.localMtime > 0 && remoteVersion.mtime > 0 && !remoteChanged) ||
       (!remoteVersion.mtime && previous.remoteMtime > 0 && localVersion.mtime > 0 && !localChanged))) {
    if (!localVersion.mtime) {
      const removed = await removeRemote(client, key, remoteVersion);
      state.files[key] = stamp(localVersion, removed);
      return { uploaded: 1, downloaded: 0 };
    }
    removeLocal(key, local);
    state.files[key] = stamp({ mtime: 0 }, remoteVersion);
    return { uploaded: 0, downloaded: 1 };
  }
  if (localVersion.mtime && (!remoteVersion.mtime || (previous ? localChanged && !remoteChanged : localVersion.mtime > remoteVersion.mtime))) {
    const uploaded = await uploadSnapshot(client, key, localVersion, remoteVersion);
    state.files[key] = stamp(localVersion, uploaded);
    return { uploaded: 1, downloaded: 0 };
  }
  if (remoteVersion.mtime && (!localVersion.mtime || (previous ? remoteChanged && !localChanged : remoteVersion.mtime > localVersion.mtime))) {
    incoming(key, local, remoteVersion.content!, store);
    state.files[key] = stamp(localSnapshot(key, local, store), remoteVersion);
    return { uploaded: 0, downloaded: 1 };
  }
  return { uploaded: 0, downloaded: 0, conflict: preserveRemoteConflict(workspace, key, local, localVersion, remoteVersion) };
}

export async function syncAll(cfg: WebDAVConfig, workspace: string, sessionsDir: string, settingsFile: string, sessionsStoreFile: string, deps: SyncDependencies = {}): Promise<SyncResult> {
  let uploaded = 0, downloaded = 0;
  const conflicts: SyncConflict[] = [];
  try {
    const client = await createWebDAVClient(cfg, deps);
    const store = deps.settingsStore || protectedStore;
    const state = loadSyncState(workspace);
    // Also sanitize pre-upgrade conflict copies even if no new conflicts arise.
    new WebDAVConflictStore(workspace).list(true);
    for (const dir of ['/iExA', '/iExA/sessions', '/iExA/memory', '/iExA/skills']) await ensureRemoteDir(client, dir);
    const sync = async (key: string, local: string) => {
      const result = await syncManagedFile(client, state, workspace, key, local, store);
      uploaded += result.uploaded; downloaded += result.downloaded;
      if (result.conflict) conflicts.push(result.conflict);
    };
    if (fs.existsSync(settingsFile) || fs.existsSync(`${settingsFile}.bak`)) await sync('settings', settingsFile);
    const syncDirectory = async (dir: string, kind: 'session' | 'memory', remoteDir: string, extension: string) => {
      assertLocalSyncPath(dir);
      fs.mkdirSync(dir, { recursive: true });
      const locals = fs.readdirSync(dir).filter(file => file.endsWith(extension));
      const entries = await remoteEntries(client, remoteDir); // Validate whole listing before writing.
      const known = Object.keys(state.files).filter(key => key.startsWith(`${kind}:`)).map(key => key.slice(kind.length + 1));
      const names = new Set([...locals, ...entries.filter(e => e.type === 'file' && e.basename.endsWith(extension)).map(e => e.basename as string), ...known]);
      for (const name of names) { assertRemoteBasename(name); await sync(`${kind}:${name}`, path.join(dir, name)); }
    };
    await syncDirectory(sessionsDir, 'session', '/iExA/sessions', '.json');
    // Do not propagate an index deletion while its conversation is in conflict.
    if (fs.existsSync(sessionsStoreFile) && !conflicts.some(conflict => conflict.key.startsWith('session:')))
      await sync('sessions_index', sessionsStoreFile);
    await syncDirectory(path.join(workspace, '.iexa-memory'), 'memory', '/iExA/memory', '.md');
    const skillsIndex = path.join(workspace, '.iexa-skills.json');
    if (fs.existsSync(skillsIndex)) await sync('skills_index', skillsIndex);
    const skillsDir = path.join(workspace, 'skills');
    assertLocalSyncPath(skillsDir);
    fs.mkdirSync(skillsDir, { recursive: true });
    const localSkills = fs.readdirSync(skillsDir, { withFileTypes: true }).filter(e => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md'))).map(e => e.name);
    const entries = await remoteEntries(client, '/iExA/skills');
    const knownSkills = Object.keys(state.files).filter(key => key.startsWith('skill:')).map(key => key.slice(6));
    for (const id of new Set([...localSkills, ...entries.filter(e => e.type === 'directory').map(e => e.basename as string), ...knownSkills])) {
      assertRemoteBasename(id);
      const local = path.join(skillsDir, id, 'SKILL.md');
      assertLocalSyncPath(local);
      await ensureRemoteDir(client, `/iExA/skills/${id}`);
      await sync(`skill:${id}`, local);
    }
    if (configFile) saveConfig({ ...cfg, lastSync: Date.now() }, store);
    saveSyncState(workspace, state);
    return { ok: true, uploaded, downloaded, conflicts };
  } catch {
    // Library errors may echo Authorization, endpoint userinfo, or response bodies.
    return { ok: false, uploaded, downloaded, conflicts, error: 'WebDAV sync failed; local credentials and policy were not imported from remote settings.' };
  }
}
async function ensureRemoteDir(client: WebDAVClient, dir: string): Promise<void> {
  if (!await client.exists(dir)) await client.createDirectory(dir, { signal: AbortSignal.timeout(30_000) });
}
async function getRemoteMetadata(client: WebDAVClient, remote: string): Promise<FileSnapshot> {
  try {
    const stat: any = await client.stat(remote, { signal: AbortSignal.timeout(30_000) });
    if (!stat || stat.type !== 'file' || !Number.isFinite(stat.size) || stat.size < 0 || stat.size > MAX_SYNC_BYTES) throw new Error('Invalid remote file metadata.');
    const modified = Date.parse(stat.lastmod);
    if (!Number.isFinite(modified) || modified <= 0) throw new Error('Invalid remote modification time.');
    const etag = stat.etag == null ? undefined : stat.etag;
    if (etag !== undefined && (typeof etag !== 'string' || etag.length > 1024 || /[\r\n\0]/.test(etag))) throw new Error('Invalid remote entity tag.');
    return { mtime: modified, etag, size: stat.size };
  } catch (error: any) {
    if (error?.status === 404 || error?.response?.status === 404) return { mtime: 0 };
    throw error;
  }
}

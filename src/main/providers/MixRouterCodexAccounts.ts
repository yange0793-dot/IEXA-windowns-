import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Only the shared shape is required; generic callers retain all model settings. */
export interface AccountProfile {
  id: string;
  name: string;
  provider: string;
  model: string;
  apiKey: string;
  baseURL?: string;
  providerName?: string;
  accountId?: string;
  accountName?: string;
  mixrouterProviderId?: string;
  apiMode?: string;
}

interface SourceAccount { id: string; label: string; key: string }
interface SourceProvider { id: string; name: string; endpoint: string; accounts: SourceAccount[] }

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const CONTROL = /[\u0000-\u001f\u007f]/;
const invalidSource = () => new Error('MixRouter Codex 渠道配置格式无效，请检查本机来源文件。');
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && !!value.trim() && value === value.trim() && value.length <= 200 && !CONTROL.test(value);

/** No renderer/API supplied filename, no writes, and no exception containing file contents. */
export function readMixRouterCodexSource(): unknown {
  let descriptor: number | undefined;
  try {
    const explicit = process.env.IEXA_MIXROUTER_PROVIDERS_FILE?.trim();
    const dataDir = process.env.MIXROUTER_DATA_DIR?.trim();
    const file = explicit || path.join(dataDir || path.join(os.homedir(), '.local', 'share', 'mixrouter', 'data'), 'providers.json');
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) throw invalidSource();
    // Bound the read too: the file may grow after fstat, and a malformed source
    // must never allocate arbitrarily much memory or leak a JSON parser excerpt.
    const buffer = Buffer.allocUnsafe(MAX_SOURCE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length > MAX_SOURCE_BYTES) throw invalidSource();
    return JSON.parse(buffer.toString('utf8', 0, length).replace(/^\uFEFF/, '')) as unknown;
  } catch {
    throw new Error('无法读取 MixRouter 渠道配置，请检查来源文件是否可读、为有效 JSON 且不超过 8MB。');
  } finally {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch { /* Never expose an OS filename error. */ } }
  }
}

/** Keep scheme, port and tenant path. Only the conventional final /v1 is equivalent. */
function endpointOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || CONTROL.test(value)) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
    return url.origin + pathname;
  } catch { return null; }
}

function credential(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!key || key.length > 65536 || CONTROL.test(key)) return null;
  // Both the public MixRouter view and older iExA clients can carry masks.
  if (key.includes('…') || key.includes('...') || /[*＊•●]{3,}/u.test(key)
    || /^[*＊•●.]+$/u.test(key) || /^(?:\[redacted\]|<redacted>|redacted|masked)$/i.test(key)) return null;
  return key;
}

function readAccounts(provider: Record<string, unknown>): SourceAccount[] {
  if (provider.keys !== undefined && !Array.isArray(provider.keys)) throw invalidSource();
  const ring = Array.isArray(provider.keys) ? provider.keys : [];
  if (!ring.length) {
    const key = credential(provider.api_key);
    return key ? [{ id: 'klegacy', label: '账号1', key }] : [];
  }
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const accounts: SourceAccount[] = [];
  for (const item of ring) {
    if (!record(item) || !identifier(item.id) || (item.enabled !== undefined && typeof item.enabled !== 'boolean')) throw invalidSource();
    const key = credential(item.key);
    if (seenIds.has(item.id)) throw invalidSource(); // An ID must identify one unambiguous record.
    seenIds.add(item.id);
    if (item.enabled === false || !key || seenKeys.has(key)) continue;
    const label = typeof item.label === 'string' && item.label.trim() && !CONTROL.test(item.label)
      ? item.label.trim().slice(0, 200) : `账号${accounts.length + 1}`;
    accounts.push({ id: item.id, label, key });
    seenKeys.add(key);
  }
  // A nonempty disabled/masked ring never falls back to the active api_key mirror.
  return accounts;
}

function sourceProviders(source: unknown): SourceProvider[] {
  if (!record(source) || !Array.isArray(source.codex)) throw invalidSource();
  const ids = new Set<string>();
  const result: SourceProvider[] = [];
  for (const item of source.codex) {
    if (!record(item) || !identifier(item.id) || ids.has(item.id)
      || (item.enabled !== undefined && typeof item.enabled !== 'boolean')) throw invalidSource();
    ids.add(item.id);
    if (item.enabled === false) continue;
    const endpoint = endpointOf(item.base_url);
    if (!endpoint) throw invalidSource();
    const name = typeof item.name === 'string' && !CONTROL.test(item.name) ? item.name.trim().slice(0, 200) : '';
    result.push({ id: item.id, name, endpoint, accounts: readAccounts(item) });
  }
  return result;
}

function matchProvider(profile: AccountProfile, providers: SourceProvider[]): SourceProvider | undefined {
  const endpoint = endpointOf(profile.baseURL);
  if (!endpoint) return;
  // ProviderFactory ignores a custom baseURL for these built-in providers.
  // Validate the actual destination before copying any source credential.
  switch (profile.provider) {
    case 'openai': case 'custom': case 'anthropic': break;
    case 'openrouter': if (endpoint !== endpointOf('https://openrouter.ai/api/v1')) return; break;
    case 'xai': if (endpoint !== endpointOf('https://api.x.ai/v1')) return; break;
    case 'deepseek': if (endpoint !== endpointOf('https://api.deepseek.com/v1')) return; break;
    // Gemini uses a fixed non-Codex endpoint; unknown implementations fail closed.
    default: return;
  }
  // Even an explicit source ID must not send a credential to a different endpoint.
  // A missing old source never silently rebinds through a coincidentally equal name.
  if (profile.mixrouterProviderId) {
    return providers.find(provider => provider.id === profile.mixrouterProviderId && provider.endpoint === endpoint);
  }
  const atEndpoint = providers.filter(provider => provider.endpoint === endpoint);
  const imported = atEndpoint.filter(provider => profile.id.startsWith(`codex-${provider.id}-`));
  const name = profile.providerName?.trim().toLowerCase();
  const matches = imported.length ? imported
    : name ? atEndpoint.filter(provider => provider.name.toLowerCase() === name) : [];
  if (matches.length > 1) throw new Error('MixRouter 渠道匹配不唯一，未导入账号；请先明确已有配置的来源。');
  return matches[0];
}

function accountIdentity(provider: SourceProvider, account: SourceAccount): string {
  return `mixrouter:${encodeURIComponent(provider.id)}:${encodeURIComponent(account.id)}`;
}

function applyAccount<T extends AccountProfile>(profile: T, provider: SourceProvider, account: SourceAccount): T {
  return {
    ...profile,
    apiKey: account.key,
    providerName: profile.providerName || provider.name || undefined,
    accountId: accountIdentity(provider, account),
    accountName: account.label,
    mixrouterProviderId: provider.id,
  };
}

/**
 * Expand only configured channel/model combinations; never create routes or import
 * the source's model settings. This function neither persists nor mutates inputs.
 * providers/accounts count unique usable source channels/accounts matched locally;
 * added/updated count actual profile changes. Callers save through SecretStore.
 * This is incremental credential copying, NOT live revocation synchronization:
 * deleting/disabling a source key/provider leaves its already imported local
 * profile and credential selectable and unchanged. No session is rebound and
 * no unavailable flag is introduced; revoke at the upstream or manage the local
 * profile separately when that behavior is required.
 */
export function mergeMixRouterCodexAccounts<T extends AccountProfile>(profiles: T[], source: unknown): {
  profiles: T[];
  providers: number;
  accounts: number;
  added: number;
  updated: number;
  changedProfileIds: string[];
} {
  const providers = sourceProviders(source); // Validate the complete source before planning changes.
  if (!Array.isArray(profiles)) throw new Error('已有模型配置格式无效，未导入 MixRouter 账号。');
  const occupiedIds = new Set<string>();
  const groups = new Map<string, { provider: SourceProvider; indices: number[] }>();
  for (let index = 0; index < profiles.length; index++) {
    const profile = profiles[index];
    if (!profile || typeof profile.id !== 'string' || !profile.id || occupiedIds.has(profile.id)) {
      throw new Error('已有模型配置标识无效或重复，未导入 MixRouter 账号。');
    }
    occupiedIds.add(profile.id);
    const provider = matchProvider(profile, providers);
    if (!provider?.accounts.length || !profile.model) continue;
    // Do not collapse different implementations or wire modes into one template.
    const groupId = JSON.stringify([provider.id, profile.provider, profile.apiMode || '', profile.model]);
    const group = groups.get(groupId);
    if (group) group.indices.push(index);
    else groups.set(groupId, { provider, indices: [index] });
  }

  const merged = [...profiles];
  const changedProfileIds: string[] = [];
  const matched = new Set<SourceProvider>();
  let added = 0, updated = 0;
  for (const [groupId, { provider, indices }] of groups) {
    matched.add(provider);
    for (const account of provider.accounts) {
      const accountId = accountIdentity(provider, account);
      const existing = indices.filter(index => {
        const profile = profiles[index];
        return (profile.mixrouterProviderId === provider.id && profile.accountId === accountId)
          || (!(profile.mixrouterProviderId && profile.accountId) && credential(profile.apiKey) === account.key);
      });
      if (existing.length) {
        for (const index of existing) {
          const before = merged[index];
          const next = applyAccount(before, provider, account);
          if (before.apiKey === next.apiKey && before.providerName === next.providerName
            && before.accountId === next.accountId && before.accountName === next.accountName
            && before.mixrouterProviderId === next.mixrouterProviderId) continue;
          merged[index] = next;
          updated++;
          changedProfileIds.push(next.id);
        }
        continue;
      }
      // IDs depend on origin/model identity, not on credentials or user-visible labels.
      const digest = crypto.createHash('sha256').update(JSON.stringify([groupId, provider.endpoint, account.id])).digest('hex').slice(0, 24);
      const id = `codex-${encodeURIComponent(provider.id)}-${digest}`;
      if (occupiedIds.has(id)) throw new Error('MixRouter 账号配置标识冲突，未导入账号。');
      occupiedIds.add(id);
      merged.push({ ...applyAccount(profiles[indices[0]], provider, account), id });
      added++;
      changedProfileIds.push(id);
    }
  }
  return {
    profiles: merged,
    providers: matched.size,
    accounts: [...matched].reduce((sum, provider) => sum + provider.accounts.length, 0),
    added,
    updated,
    changedProfileIds,
  };
}

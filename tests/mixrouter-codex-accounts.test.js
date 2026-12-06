const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  readMixRouterCodexSource,
  mergeMixRouterCodexAccounts: merge,
} = require('../dist/main/providers/MixRouterCodexAccounts');

// All credentials below are synthetic fixtures; no user's source or vault is read.
const key1 = 'fixture-account-one';
const key2 = 'fixture-account-two';
const key3 = 'fixture-account-three';
const account = (id, key, extra = {}) => ({ id, label: `Account ${id}`, key, ...extra });
const provider = (extra = {}) => ({
  id: 'channel-a', name: 'Example Relay', base_url: 'https://relay.invalid/tenant/v1',
  enabled: true, wire_api: 'responses', model: 'source-only-model', models: ['source-other-model'],
  api_key: key2, active_key: 'k2', keys: [account('k1', key1), account('k2', key2)], ...extra,
});
const source = (...providers) => ({ version: 2, current: { codex: 'channel-a' }, claude: [], codex: providers });
const profile = (extra = {}) => ({
  id: 'existing-profile', name: 'My unchanged model name', provider: 'custom', model: 'my-model',
  apiKey: key1, baseURL: 'https://relay.invalid/tenant/v1', providerName: 'Example Relay',
  apiMode: 'responses', contextWindow: 200000, contextCompactionLimit: 160000, maxOutputTokens: 32000,
  userAgent: 'IexaFixture/1', visionCapability: 'native', fastModeSupported: true, fastModeDefault: true,
  reasoningLevels: ['low', 'high', 'max'], tokenPrice: { input: 1, output: 2 },
  customMetadata: { retained: ['arbitrary', 'nested', 'properties'] }, ...extra,
});
function frozen(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) frozen(child);
  }
  return value;
}
const identity = (pid, kid) => `mixrouter:${pid}:${kid}`;

function fixtureFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-codex-accounts-'));
  const names = ['IEXA_MIXROUTER_PROVIDERS_FILE', 'MIXROUTER_DATA_DIR'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  t.after(() => {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('preserves matching profile ID and all model settings while adding another account', () => {
  const original = frozen(profile());
  const config = frozen(source(provider()));
  const result = merge(frozen([original]), config);
  assert.equal(result.providers, 1);
  assert.equal(result.accounts, 2);
  assert.equal(result.added, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.profiles.length, 2);
  const first = result.profiles.find(p => p.id === original.id);
  assert.equal(first.apiKey, key1, 'active_key must not replace the already used credential');
  assert.equal(first.accountId, identity('channel-a', 'k1'));
  assert.equal(first.accountName, 'Account k1');
  const second = result.profiles.find(p => p.apiKey === key2);
  for (const field of ['name', 'provider', 'model', 'baseURL', 'apiMode', 'contextWindow', 'contextCompactionLimit',
    'maxOutputTokens', 'userAgent', 'visionCapability', 'fastModeSupported', 'fastModeDefault',
    'reasoningLevels', 'tokenPrice', 'customMetadata']) {
    assert.deepEqual(second[field], original[field], field);
  }
  assert.equal(original.accountId, undefined);
  assert.equal(config.codex[0].active_key, 'k2');
  assert.deepEqual(new Set(result.changedProfileIds), new Set(result.profiles.map(p => p.id)));
});

test('is idempotent and produces stable IDs without depending on credentials or account labels', () => {
  const config = source(provider());
  const once = merge([profile()], config);
  const twice = merge(frozen(once.profiles), frozen(config));
  assert.deepEqual(twice.profiles, once.profiles);
  assert.deepEqual([twice.added, twice.updated, twice.changedProfileIds], [0, 0, []]);
  assert.deepEqual(merge([profile()], config).profiles.map(p => p.id), once.profiles.map(p => p.id));
  const changed = source(provider({ keys: [account('k1', key1), account('k2', key3, { label: 'Different label' })] }));
  const fresh = merge([profile()], changed);
  assert.equal(fresh.profiles.find(p => p.accountId === identity('channel-a', 'k2')).id,
    once.profiles.find(p => p.accountId === identity('channel-a', 'k2')).id);
});

test('creates a variant for every existing model, never imports source-only models', () => {
  const result = merge([profile(), profile({ id: 'second-model', model: 'another-existing-model', apiKey: key2 })], source(provider()));
  assert.equal(result.profiles.length, 4);
  assert.deepEqual(new Set(result.profiles.map(p => p.model)), new Set(['my-model', 'another-existing-model']));
  assert.deepEqual([result.providers, result.accounts, result.added, result.updated], [1, 2, 2, 2]);
  assert.equal(result.profiles.find(p => p.id === 'second-model').accountId, identity('channel-a', 'k2'));
});

test('keeps different wire protocols as separate templates and never adopts source protocol', () => {
  const result = merge([profile(), profile({ id: 'chat-profile', apiMode: 'chat_completions' })], source(provider({ wire_api: 'gemini' })));
  assert.equal(result.profiles.length, 4);
  assert.equal(result.profiles.filter(p => p.apiMode === 'responses').length, 2);
  assert.equal(result.profiles.filter(p => p.apiMode === 'chat_completions').length, 2);
});

test('retains untracked old credentials, adding variants rather than changing the old profile', () => {
  const old = frozen(profile({ apiKey: 'fixture-untracked-old-credential' }));
  const result = merge([old], source(provider()));
  assert.equal(result.profiles[0], old);
  assert.deepEqual([result.added, result.updated], [2, 0]);
  assert.equal(result.profiles.length, 3);
  assert.deepEqual(merge(result.profiles, source(provider())).profiles, result.profiles);
});

test('rotates credentials by exact source key ID and updates aliases without creating profiles', () => {
  const once = merge([profile()], source(provider()));
  const untouched = profile({ id: 'legacy-untracked', apiKey: key1 });
  const input = frozen([...once.profiles, untouched]);
  const result = merge(input, source(provider({ keys: [account('k1', key3, { label: 'Renamed account' }), account('k2', key2)] })));
  assert.deepEqual([result.added, result.updated], [0, 1]);
  const updated = result.profiles.find(p => p.id === 'existing-profile');
  assert.equal(updated.apiKey, key3);
  assert.equal(updated.accountName, 'Renamed account');
  assert.equal(updated.accountId, identity('channel-a', 'k1'));
  assert.equal(result.profiles.find(p => p.id === 'legacy-untracked'), untouched);
  assert.equal(input[0].apiKey, key1);
});

test('updates a tracked account even when its label and the source channel name change', () => {
  const once = merge([profile()], source(provider()));
  const result = merge(once.profiles, source(provider({ name: 'Renamed source', keys: [account('k1', key1, { label: 'New alias' }), account('k2', key2)] })));
  assert.equal(result.updated, 1);
  assert.equal(result.profiles[0].providerName, 'Example Relay');
  assert.equal(result.profiles[0].accountName, 'New alias');
});

test('matches previous codex provider ID prefixes only at the same complete endpoint', () => {
  const original = profile({ id: 'codex-channel-a-my-model', providerName: undefined, baseURL: 'https://RELAY.invalid:443/tenant/' });
  const result = merge([original], source(provider()));
  assert.equal(result.profiles.length, 2);
  assert.equal(result.profiles[0].id, original.id);
  assert.equal(result.profiles[0].baseURL, original.baseURL);
  const wrongEndpoint = profile({ ...original, baseURL: 'https://relay.invalid/other/v1' });
  assert.deepEqual(merge([wrongEndpoint], source(provider())).profiles, [wrongEndpoint]);
});

test('can annotate a channel-marked old profile without replacing its matching credential or ID', () => {
  const original = profile({ mixrouterProviderId: 'channel-a', providerName: 'A local alias' });
  const result = merge([original], source(provider()));
  assert.equal(result.profiles[0].id, original.id);
  assert.equal(result.profiles[0].accountId, identity('channel-a', 'k1'));
  assert.deepEqual([result.added, result.updated], [1, 1]);
});

test('separates identical key IDs and repeated credentials across different channels', () => {
  const a = provider({ keys: [account('klegacy', key1), account('k2', key2)] });
  const b = provider({ id: 'channel-b', name: 'Another relay', base_url: 'https://other.invalid/tenant/v1', keys: [account('klegacy', key1), account('k2', key3)] });
  const profiles = [profile(), profile({ id: 'other-profile', providerName: b.name, baseURL: b.base_url })];
  const result = merge(profiles, source(a, b));
  assert.deepEqual([result.providers, result.accounts, result.added], [2, 4, 2]);
  assert.equal(result.profiles.find(p => p.id === 'other-profile').accountId, identity('channel-b', 'klegacy'));
  for (const p of result.profiles.filter(p => p.mixrouterProviderId === 'channel-a')) assert.notEqual(p.apiKey, key3);
  for (const p of result.profiles.filter(p => p.mixrouterProviderId === 'channel-b')) assert.notEqual(p.apiKey, key2);
});

test('same-named channels are disambiguated by the full endpoint, including tenant paths', () => {
  const other = provider({ id: 'channel-b', base_url: 'https://relay.invalid/other/v1', keys: [account('k1', key3)] });
  const result = merge([profile()], source(provider(), other));
  assert.equal(result.providers, 1);
  assert.equal(result.accounts, 2);
  assert.ok(result.profiles.every(p => p.mixrouterProviderId === 'channel-a'));
});

test('does not match by hostname, name, or credential alone, nor silently move an explicit source', () => {
  const cases = [
    profile({ providerName: undefined }),
    profile({ providerName: 'Different name' }),
    profile({ baseURL: 'https://relay.invalid/other/v1' }),
    profile({ baseURL: 'http://relay.invalid/tenant/v1' }),
    profile({ baseURL: 'https://relay.invalid:8443/tenant/v1' }),
    profile({ baseURL: 'https://different.invalid/tenant/v1' }),
    profile({ mixrouterProviderId: 'missing-source' }),
    profile({ mixrouterProviderId: 'channel-a', baseURL: 'https://different.invalid/tenant/v1' }),
  ];
  for (const original of cases) {
    const result = merge([original], source(provider()));
    assert.deepEqual(result.profiles, [original]);
    assert.deepEqual([result.providers, result.added, result.updated], [0, 0, 0]);
  }
});

test('fixed-endpoint and unsupported providers never import credentials for an ignored custom endpoint', () => {
  for (const type of ['openrouter', 'xai', 'deepseek', 'gemini', 'unknown-provider']) {
    const original = frozen(profile({ provider: type, mixrouterProviderId: 'channel-a' }));
    const result = merge([original], frozen(source(provider())));
    assert.deepEqual(result.profiles, [original], type);
    assert.deepEqual([result.providers, result.accounts, result.added, result.updated], [0, 0, 0, 0], type);
  }
});

test('fixed-endpoint providers import only when the declared and actual destinations agree', () => {
  const { ProviderFactory } = require('../dist/main/providers/ProviderFactory');
  const endpoints = { openrouter: 'https://openrouter.ai/api/v1', xai: 'https://api.x.ai/v1', deepseek: 'https://api.deepseek.com/v1' };
  for (const [type, baseURL] of Object.entries(endpoints)) {
    const result = merge([profile({ provider: type, baseURL })], source(provider({ base_url: baseURL })));
    assert.equal(result.profiles.length, 2, type);
    for (const item of result.profiles) {
      const upstream = ProviderFactory.create({ type, baseURL: item.baseURL, model: item.model, apiKey: item.apiKey });
      assert.equal(upstream.baseURL, baseURL, 'actual provider destination must equal the verified source');
    }
  }
});

test('ambiguous name-and-endpoint matching fails closed with no sensitive values in errors', () => {
  const existing = frozen([profile()]);
  const config = frozen(source(provider(), provider({ id: 'another-source', keys: [account('k3', key3)] })));
  assert.throws(() => merge(existing, config), error => {
    assert.match(error.message, /不唯一/);
    for (const key of [key1, key2, key3]) assert.ok(!error.message.includes(key));
    return true;
  });
  assert.equal(existing[0].accountId, undefined);
});

test('provider ID metadata takes precedence over ambiguous display names', () => {
  const result = merge([profile({ mixrouterProviderId: 'channel-a' })], source(provider(), provider({ id: 'another-source' })));
  assert.equal(result.providers, 1);
  assert.ok(result.profiles.every(p => p.mixrouterProviderId === 'channel-a'));
});

test('does not import unconfigured channels or the Claude group', () => {
  const config = source(provider({ id: 'unconfigured', name: 'Not configured' }));
  config.claude = [provider()];
  const result = merge([profile()], config);
  assert.deepEqual([result.providers, result.accounts, result.added, result.updated], [0, 0, 0, 0]);
  assert.equal(result.profiles.length, 1);
});

test('disabled channels and explicit disabled rings never fall back to the active mirror', () => {
  const configs = [
    source(provider({ enabled: false })),
    source(provider({ api_key: key3, keys: [account('k1', key1, { enabled: false }), account('k2', key2, { enabled: false })] })),
    source(provider({ api_key: key3, keys: [account('k1', '***')] })),
  ];
  for (const config of configs) {
    const original = frozen(profile());
    const result = merge([original], frozen(config));
    assert.equal(result.profiles[0], original);
    assert.deepEqual([result.accounts, result.added, result.updated], [0, 0, 0]);
  }
});

test('uses klegacy for old single-key providers, including an empty legacy ring', () => {
  for (const keys of [undefined, []]) {
    const config = source(provider({ keys, api_key: key1 }));
    const result = merge([profile()], config);
    assert.equal(result.accounts, 1);
    assert.equal(result.added, 0);
    assert.equal(result.profiles[0].accountId, identity('channel-a', 'klegacy'));
    assert.equal(result.profiles[0].accountName, '账号1');
    assert.equal(merge(result.profiles, config).updated, 0);
  }
});

test('deduplicates enabled credentials and ignores disabled, empty, and masked values', () => {
  const config = source(provider({ keys: [
    account('disabled', key1, { enabled: false }), account('k1', key1), account('duplicate-value', key1),
    account('k2', key2), account('empty', ''), account('mask1', '***'), account('mask2', 'prefix…suffix'),
    account('mask3', 'prefix...suffix'), account('mask4', '[REDACTED]'), account('invalid-control', 'bad\ncredential'),
  ] }));
  const result = merge([profile()], config);
  assert.deepEqual([result.accounts, result.profiles.length], [2, 2]);
  assert.deepEqual(new Set(result.profiles.map(p => p.accountId)), new Set([identity('channel-a', 'k1'), identity('channel-a', 'k2')]));
});

test('ignores the public masked source rather than treating its masks as credentials', () => {
  const publicProvider = provider({ api_key: undefined, keys: [{ id: 'k1', label: 'Public account', key_masked: 'prefix…suffix', enabled: true }] });
  const result = merge([profile()], source(publicProvider));
  assert.equal(result.added, 0);
  assert.equal(result.updated, 0);
});

test('removed accounts leave existing profiles and IDs untouched', () => {
  const once = merge([profile()], source(provider()));
  const retained = once.profiles.find(p => p.accountId === identity('channel-a', 'k2'));
  const result = merge(frozen(once.profiles), source(provider({ keys: [account('k1', key1)] })));
  assert.equal(result.profiles.length, 2);
  assert.equal(result.profiles.find(p => p.id === retained.id), retained);
  assert.equal(result.updated, 0);
});

test('later source disablement or provider removal retains local credentials without replacement or unavailable flags', () => {
  const once = merge([profile()], source(provider()));
  const input = frozen(once.profiles);
  const snapshots = [
    source(provider({ api_key: key2, active_key: 'k2', keys: [account('k1', key3, { enabled: false }), account('k2', key2)] })),
    source(provider({ api_key: key3, keys: [account('k1', key3, { enabled: false }), account('k2', key2, { enabled: false })] })),
    source(provider({ enabled: false })),
    source(),
  ];
  for (const snapshot of snapshots) {
    const result = merge(input, frozen(snapshot));
    assert.deepEqual(result.profiles, input);
    assert.ok(result.profiles.every((p, index) => p === input[index]));
    assert.equal(result.profiles[0].apiKey, key1, 'keep local old key, never replace it with source active_key');
    assert.equal(result.profiles[0].accountId, identity('channel-a', 'k1'));
    assert.ok(result.profiles.every(p => !Object.hasOwn(p, 'unavailable')));
    assert.deepEqual([result.added, result.updated, result.changedProfileIds], [0, 0, []]);
  }
});

test('changed source key IDs preserve old tracked variants even when the credential is reused', () => {
  const once = merge([profile()], source(provider()));
  const original = once.profiles[0];
  const result = merge(frozen(once.profiles), source(provider({ keys: [account('replacement-id', key1), account('k2', key2)] })));
  assert.equal(result.profiles[0], original);
  assert.equal(result.added, 1);
  assert.equal(result.updated, 0);
  assert.equal(result.profiles.at(-1).accountId, identity('channel-a', 'replacement-id'));
});

test('a stable generated ID collision fails without overwriting an unrelated profile', () => {
  const once = merge([profile()], source(provider()));
  const generated = once.profiles.find(p => p.apiKey === key2);
  const unrelated = profile({ id: generated.id, providerName: 'Unrelated', baseURL: 'https://unrelated.invalid/v1' });
  const input = frozen([profile(), unrelated]);
  assert.throws(() => merge(input, source(provider())), /标识冲突/);
  assert.equal(input[0].accountId, undefined);
  assert.equal(input[1], unrelated);
});

test('validates the entire source before returning any changes and never mutates inputs on failure', () => {
  const input = frozen([profile()]);
  const cases = [null, {}, { codex: {} }, source(provider(), provider()),
    source(provider({ keys: [account('same-id', key1), account('same-id', key2)] })),
    source(provider({ keys: [account('', key1)] })), source(provider({ keys: 'not-an-array' })),
    source(provider(), provider({ id: 'bad-other', base_url: `not-a-url-${key3}` })),
  ];
  for (const config of cases) {
    assert.throws(() => merge(input, frozen(config)), error => {
      for (const key of [key1, key2, key3]) assert.ok(!error.message.includes(key));
      return true;
    });
    assert.equal(input[0].accountId, undefined);
  }
});

test('loads only the process-configured source with explicit-file precedence and no writes', t => {
  const root = fixtureFile(t);
  const explicit = path.join(root, 'chosen.json');
  const data = path.join(root, 'providers.json');
  const original = '\uFEFF' + JSON.stringify(source(provider()));
  fs.writeFileSync(explicit, original);
  fs.writeFileSync(data, JSON.stringify(source()));
  process.env.IEXA_MIXROUTER_PROVIDERS_FILE = explicit;
  process.env.MIXROUTER_DATA_DIR = root;
  assert.equal(readMixRouterCodexSource().codex.length, 1);
  assert.equal(fs.readFileSync(explicit, 'utf8'), original);
  delete process.env.IEXA_MIXROUTER_PROVIDERS_FILE;
  assert.deepEqual(readMixRouterCodexSource(), source());
});

test('default source is the fixed MixRouter data directory below the OS home', t => {
  const root = fixtureFile(t);
  const original = os.homedir;
  os.homedir = () => root;
  t.after(() => { os.homedir = original; });
  const data = path.join(root, '.local', 'share', 'mixrouter', 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify(source()));
  assert.deepEqual(readMixRouterCodexSource(), source());
});

test('reader rejects oversize, directory, missing and malformed inputs without leaking content or path', t => {
  const root = fixtureFile(t);
  const file = path.join(root, `sensitive-path-${key3}.json`);
  process.env.IEXA_MIXROUTER_PROVIDERS_FILE = file;
  const safeFailure = () => assert.throws(readMixRouterCodexSource, error => {
    assert.ok(!error.message.includes(root));
    assert.ok(!error.message.includes(key3));
    assert.ok(!error.message.includes('SyntaxError'));
    assert.match(error.message, /8MB/);
    return true;
  });
  safeFailure();
  fs.writeFileSync(file, `{"private":"${key3}" invalid JSON`);
  safeFailure();
  fs.writeFileSync(file, ' ');
  fs.truncateSync(file, 8 * 1024 * 1024 + 1);
  safeFailure();
  process.env.IEXA_MIXROUTER_PROVIDERS_FILE = root;
  safeFailure();
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

const response = (data, ok = true) => ({ ok, json: async () => data });
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
function profile(id, accountId, model = 'gpt-6', providerName = 'Mix', accountName = '账号 ' + accountId) {
  return { id, accountId, accountName, model, provider: 'openai', providerName, name: providerName + ' / ' + model,
    apiKey: 'sk-share...1234', mixrouterProviderId: 'codex-' + providerName };
}

async function fixture(t, customProfiles) {
  const dom = new JSDOM(`<div id="modelSelectorWrap">
    <button id="modelSelector"><span id="modelSelectorLabel"></span></button>
    <div id="modelSelectorMenu" style="display:none">
      <button id="modelSelectorBack"></button><span id="modelSelectorHeading"></span>
      <div id="modelSelectorList"></div>
      <footer><button id="modelSelectorRefresh">刷新列表</button></footer>
    </div></div><span id="modelBarHint"></span>`, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  require('./helpers/install-i18n')(w);
  const profiles = customProfiles || [
    profile('a-main', 'a'), profile('a-small', 'a', 'gpt-small'), profile('a-small-copy', 'a', 'gpt-small'),
    profile('b-main', 'b'), profile('b-small', 'b', 'gpt-small'), profile('c-small', 'c', 'gpt-small'),
    profile('other-a', 'd', 'gpt-6', 'Other'), profile('other-b', 'e', 'gpt-6', 'Other'),
  ];
  const calls = [], events = [], errors = [];
  const state = { sync: null, bind: null, read: null };
  w.fetch = async (url, options = {}) => {
    const call = { url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null };
    calls.push(call);
    if (url === '/api/profiles/sync-mixrouter-codex' && call.method === 'POST') {
      return state.sync ? state.sync() : response({ ok: true, providers: 2, accounts: 5, added: 0, updated: 0, changedProfileIds: [] });
    }
    if (url === '/api/profiles' && call.method === 'GET') {
      return state.read ? state.read() : response({ profiles: JSON.parse(JSON.stringify(profiles)), activeProfileId: 'b-main' });
    }
    if (/^\/api\/sessions\/[^/]+\/model$/.test(url) && call.method === 'PUT') {
      if (state.bind) return state.bind(call);
      const selected = profiles.find(item => item.id === call.body.profileId);
      return response({ session: { id: decodeURIComponent(url.split('/')[3]), modelSelectionRequired: false,
        modelBinding: { profileId: selected.id, model: selected.model } } });
    }
    throw Error('Unexpected request: ' + call.method + ' ' + url);
  };
  w.noteError = message => errors.push(message);
  w.document.addEventListener('iexa:active-profile', event => events.push({ ...event.detail }));
  w.eval(`
    const API_BASE = '';
    const THINKING_LEVELS = { off: {}, low: {}, medium: {}, high: {}, xhigh: {}, max: {}, ultra: {} };
    let currentSessionId = 'current', visibleSessionId = 'visible', isProcessing = false, currentThinkingLevel = 'medium';
    let sessionsCache = [
      { id: 'visible', modelBinding: { profileId: '${profiles[0].id}', model: '${profiles[0].model}' }, transcript: ['keep'] },
      { id: 'current', modelBinding: { profileId: '${profiles[0].id}', model: '${profiles[0].model}' }, transcript: ['peer'] },
      { id: 'blank', modelSelectionRequired: true },
    ];
    const escapeHtml = value => { const span = document.createElement('span'); span.textContent = value; return span.innerHTML; };
    function addError(message) { window.noteError(message); }
    let mutations = 0;
    function beginSessionMutation() { mutations++; }
    function endSessionMutation() { mutations--; }
    ${fs.readFileSync('src/renderer/services/ModelProfiles.js', 'utf8')}
    applyThinkingLevelUI = () => {};
    applyContextCompactionUI = () => {};
    window.picker = {
      refresh: refreshModelSelector, open: setModelMenuOpen,
      select: selectModelProfile, busy: value => { isProcessing = value; },
      session: id => sessionsCache.find(item => item.id === id),
      globalId: () => activeProfileId, mutations: () => mutations,
      show: async id => { visibleSessionId = id; await refreshModelSelector(); },
    };
    initModelSelectorControl();
  `);
  await w.picker.refresh();
  const list = () => w.document.getElementById('modelSelectorList');
  const menu = () => w.document.getElementById('modelSelectorMenu');
  const feedback = () => w.document.getElementById('modelSelectorFeedback').textContent;
  const openChannel = (provider = 'mix') => {
    w.picker.open(true);
    [...list().querySelectorAll('[data-provider]')].find(item => item.dataset.provider === provider).click();
  };
  const enterAccounts = async () => { list().querySelector('[data-action="accounts"]').click(); await settle(); };
  const account = id => [...list().querySelectorAll('[data-account]')].find(item => item.dataset.account === id);
  const key = key => w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const bindings = () => calls.filter(call => call.method === 'PUT');
  const syncs = () => calls.filter(call => call.method === 'POST');
  return { w, profiles, calls, events, errors, state, list, menu, feedback, openChannel, enterAccounts, account, key, bindings, syncs };
}

test('channel counts and model rows deduplicate profiles and use the active account', async t => {
  const f = await fixture(t);
  f.w.picker.open(true);
  assert.equal(f.list().querySelector('[data-provider="mix"] .model-selector-count').textContent, '2 个模型');
  f.list().querySelector('[data-provider="mix"]').click();
  assert.deepEqual([...f.list().querySelectorAll('[data-id]')].map(item => item.dataset.id), ['a-main', 'a-small']);
  assert.equal(f.list().querySelector('[data-action="accounts"] .model-selector-option-desc').textContent, '账号 a');
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, 'Mix · 账号 a / gpt-6');
  assert.equal(f.syncs().length, 0, 'ordinary menu navigation never syncs');
  assert.equal(f.bindings().length, 0);
});

test('first account visit syncs once, preserves focus and imports without switching any session', async t => {
  const f = await fixture(t);
  f.state.sync = async () => {
    f.profiles.push(profile('fresh-main', 'fresh'));
    return response({ ok: true, providers: 2, accounts: 6, added: 1, updated: 2, changedProfileIds: ['fresh-main'] });
  };
  f.openChannel();
  await f.enterAccounts();
  assert.equal(f.menu().dataset.level, 'accounts');
  assert.equal(f.menu().style.display, 'flex');
  assert.equal(f.account('account:fresh').textContent.includes('账号 fresh'), true);
  assert.equal(f.w.document.activeElement.dataset.account, 'account:a');
  assert.match(f.feedback(), /6 个账号.*新增 1 项.*更新 2 项/);
  assert.match(f.list().querySelector('.model-selector-account-note').textContent, /首次进入自动同步/);
  assert.equal(f.bindings().length, 0);
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'a-main');
  assert.equal(f.w.picker.session('current').modelBinding.profileId, 'a-main');
  f.w.document.getElementById('modelSelectorBack').click();
  await f.enterAccounts();
  assert.equal(f.syncs().length, 1);
  f.list().querySelector('[data-action="sync-accounts"]').click();
  await settle();
  assert.equal(f.syncs().length, 2, 'explicit button permits a new sync');
});

test('same-model account switch targets only the visible session and announces its exact balance profile', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.events.length = 0;
  f.account('account:b').click(); await settle();
  assert.deepEqual(f.bindings(), [{ url: '/api/sessions/visible/model', method: 'PUT', body: { profileId: 'b-main' } }]);
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'b-main');
  assert.equal(f.w.picker.session('visible').modelBinding.model, 'gpt-6');
  assert.deepEqual([...f.w.picker.session('visible').transcript], ['keep']);
  assert.equal(f.w.picker.session('current').modelBinding.profileId, 'a-main');
  assert.equal(f.w.picker.globalId(), 'b-main', 'global active profile is never written');
  assert.ok(f.events.length > 0);
  assert.ok(f.events.every(event => event.id === 'b-main' && event.provider === 'openai'));
  assert.equal(f.menu().style.display, 'none');
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, 'Mix · 账号 b / gpt-6');
  f.openChannel();
  assert.deepEqual([...f.list().querySelectorAll('[data-id]')].map(item => item.dataset.id), ['b-main', 'b-small']);
  assert.equal(f.w.picker.mutations(), 0);
});

test('another channel or an unbound conversation only stages an account until a model is chosen', async t => {
  const f = await fixture(t);
  f.openChannel('other'); await f.enterAccounts();
  f.account('account:e').click(); await settle();
  assert.equal(f.bindings().length, 0);
  assert.equal(f.menu().dataset.level, 'models');
  assert.deepEqual([...f.list().querySelectorAll('[data-id]')].map(item => item.dataset.id), ['other-b']);
  assert.match(f.feedback(), /请选择模型/);
  f.list().querySelector('[data-id="other-b"]').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'other-b');
  await f.w.picker.show('blank');
  f.openChannel(); await f.enterAccounts();
  const before = f.bindings().length;
  f.account('account:b').click(); await settle();
  assert.equal(f.bindings().length, before);
  assert.equal(f.w.picker.session('blank').modelSelectionRequired, true);
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, '请选择模型');
  f.list().querySelector('[data-id="b-main"]').click(); await settle();
  assert.equal(f.bindings().at(-1).url, '/api/sessions/blank/model');
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'other-b');
});

test('a key without the current model cannot silently change models', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.account('account:c').click(); await settle();
  assert.equal(f.bindings().length, 0);
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'a-main');
  assert.match(f.feedback(), /没有 gpt-6.*当前会话未更改/);
  assert.equal(f.menu().dataset.level, 'models');
  assert.equal(f.list().querySelector('[data-id]').dataset.id, 'c-small');
  assert.equal(f.list().querySelector('[aria-checked="true"]'), null);
  f.list().querySelector('[data-id="c-small"]').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'c-small');
});

test('sync prevents concurrent requests, exposes failure and never closes or changes focus on error', async t => {
  const f = await fixture(t);
  const held = deferred();
  f.state.sync = () => held.promise;
  f.openChannel(); await f.enterAccounts();
  const focused = f.w.document.activeElement.dataset.account;
  f.list().querySelector('[data-action="sync-accounts"]').click();
  assert.equal(f.syncs().length, 1);
  assert.equal(f.list().querySelector('[data-action="sync-accounts"]').getAttribute('aria-disabled'), 'true');
  held.resolve(response({ ok: false, error: 'sk-raw-error-must-not-be-reflected' }, false)); await settle();
  assert.match(f.feedback(), /同步失败/);
  assert.doesNotMatch(f.feedback(), /sk-raw/);
  assert.equal(f.w.document.activeElement.dataset.account, focused);
  assert.equal(f.menu().style.display, 'flex');
  assert.equal(f.bindings().length, 0);
  f.state.sync = async () => { throw Error('offline'); };
  f.list().querySelector('[data-action="sync-accounts"]').click(); await settle();
  assert.match(f.feedback(), /同步失败/);
  assert.equal(f.syncs().length, 2);
});

test('HTTP, network and busy account-switch failures keep the old binding and account menu usable', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.state.bind = async () => response({ error: '账号暂时不可用' }, false);
  f.account('account:b').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'a-main');
  assert.equal(f.account('account:a').getAttribute('aria-checked'), 'true');
  assert.match(f.feedback(), /账号暂时不可用/);
  assert.equal(f.menu().style.display, 'flex');
  f.state.bind = async () => { throw Error('offline'); };
  f.account('account:b').click(); await settle();
  assert.match(f.feedback(), /切换本会话模型失败/);
  f.w.picker.busy(true);
  const before = f.bindings().length;
  f.account('account:b').click(); await settle();
  assert.equal(f.bindings().length, before);
  assert.match(f.feedback(), /正在执行/);
  assert.equal(f.w.picker.mutations(), 0);
  assert.equal(f.menu().dataset.level, 'accounts');
});

test('an in-flight switch is serialized and its reply cannot repaint another visible conversation', async t => {
  const f = await fixture(t);
  const held = deferred();
  f.state.bind = () => held.promise;
  f.openChannel(); await f.enterAccounts();
  f.account('account:b').click();
  f.account('account:c').click();
  assert.equal(f.bindings().length, 1);
  await f.w.picker.show('current');
  f.events.length = 0;
  held.resolve(response({ session: { id: 'visible', modelBinding: { profileId: 'b-main', model: 'gpt-6' } } }));
  await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'b-main');
  assert.equal(f.w.picker.session('current').modelBinding.profileId, 'a-main');
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, 'Mix · 账号 a / gpt-6');
  assert.equal(f.events.length, 0);
  assert.equal(f.menu().style.display, 'flex');
  assert.equal(f.account('account:a').getAttribute('aria-checked'), 'true');
  assert.equal(f.w.picker.mutations(), 0);
});

test('keyboard enters three levels, refresh preserves account focus, and Escape/Left return one level', async t => {
  const f = await fixture(t);
  f.w.picker.open(true);
  f.key('ArrowRight');
  assert.equal(f.w.document.activeElement.dataset.id, 'a-main');
  f.key('Home');
  assert.equal(f.w.document.activeElement.dataset.action, 'accounts');
  f.key('ArrowRight'); await settle();
  assert.equal(f.w.document.activeElement.dataset.account, 'account:a');
  f.key('ArrowDown');
  assert.equal(f.w.document.activeElement.dataset.account, 'account:b');
  await f.w.picker.refresh();
  assert.equal(f.menu().dataset.level, 'accounts');
  assert.equal(f.w.document.activeElement.dataset.account, 'account:b');
  f.key('Home');
  assert.equal(f.w.document.activeElement.dataset.action, 'sync-accounts');
  f.key('End');
  assert.equal(f.w.document.activeElement.dataset.account, 'account:c');
  f.key('Escape');
  assert.equal(f.menu().dataset.level, 'models');
  assert.equal(f.w.document.activeElement.dataset.action, 'accounts');
  f.key('ArrowLeft');
  assert.equal(f.menu().dataset.level, 'providers');
  assert.equal(f.w.document.activeElement.dataset.provider, 'mix');
  f.key('Escape');
  assert.equal(f.menu().style.display, 'none');
  assert.equal(f.w.document.activeElement.id, 'modelSelector');
});

test('Enter and Space activate account choices and refresh button retains its focus at the account level', async t => {
  const f = await fixture(t);
  f.openChannel();
  f.key('Home'); f.key('Enter'); await settle();
  const refresh = f.w.document.getElementById('modelSelectorRefresh');
  refresh.click(); await settle();
  assert.equal(f.w.document.activeElement, refresh);
  assert.equal(f.menu().dataset.level, 'accounts');
  f.account('account:b').focus(); f.key(' '); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'b-main');
});

test('account metadata and model text are escaped; identical masks never merge account ids', async t => {
  const f = await fixture(t);
  f.profiles.push(profile('unsafe-model', 'a', '<img src=x onerror=alert(2)>'));
  f.profiles.find(item => item.id === 'a-main').accountName = '<img src=x onerror=alert(1)>';
  f.profiles.find(item => item.id === 'a-small').accountName = '<img src=x onerror=alert(1)>';
  f.profiles.find(item => item.id === 'a-small-copy').accountName = '<img src=x onerror=alert(1)>';
  f.profiles.find(item => item.id === 'unsafe-model').accountName = '<img src=x onerror=alert(1)>';
  f.profiles.find(item => item.id === 'b-main').apiKey = 'sk-unexpected-raw-key';
  await f.w.picker.refresh();
  f.openChannel();
  assert.equal(f.list().querySelector('img'), null);
  assert.match(f.list().querySelector('[data-id="unsafe-model"]').textContent, /<img src=x/);
  await f.enterAccounts();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 3);
  assert.equal(f.list().querySelector('img'), null);
  assert.match(f.account('account:a').textContent, /<img src=x/);
  assert.match(f.account('account:a').textContent, /sk-share\.\.\.1234/);
  assert.doesNotMatch(f.list().textContent, /sk-unexpected-raw-key/);
  assert.equal(f.account('account:b').dataset.account, 'account:b');
});

test('legacy single-account models stay together while ambiguous same-model profiles remain separate', async t => {
  const legacy = (id, model) => ({ id, model, provider: 'openai', providerName: 'Mix', name: 'Mix / ' + model, apiKey: 'sk-share...1234' });
  const f = await fixture(t, [legacy('legacy-main', 'gpt-6'), legacy('legacy-small', 'gpt-small')]);
  f.openChannel();
  assert.equal(f.list().querySelectorAll('[data-id]').length, 2);
  await f.enterAccounts();
  assert.deepEqual([...f.list().querySelectorAll('[data-account]')].map(item => item.dataset.account), ['legacy:legacy-main']);
  f.profiles.push(legacy('different-key', 'gpt-6'));
  await f.w.picker.refresh();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 3, 'mask collision cannot identify the underlying key');
  assert.ok(f.account('legacy:different-key'));
});

test('removing the open channel on refresh returns to provider level and read failures retain feedback', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.profiles.splice(0, 6);
  await f.w.picker.refresh();
  assert.equal(f.menu().dataset.level, 'providers');
  assert.equal(f.w.document.getElementById('modelSelectorBack').hidden, true);
  assert.equal(f.list().querySelector('[data-provider]').dataset.provider, 'other');
  f.state.read = async () => { throw Error('offline'); };
  f.w.document.getElementById('modelSelectorRefresh').click(); await settle();
  assert.match(f.feedback(), /刷新模型列表失败/);
  assert.equal(f.menu().style.display, 'flex');
});

test('metadata without account ids stays distinct and sync migration keeps the focused profile', async t => {
  const first = profile('first', 'unused');
  const second = profile('second', 'unused', 'gpt-small');
  delete first.accountId; delete second.accountId;
  first.accountName = 'first'; second.accountName = 'second';
  const f = await fixture(t, [first, second]);
  const held = deferred();
  f.state.sync = () => held.promise;
  f.openChannel(); await f.enterAccounts();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 2);
  f.account('legacy:second').focus();
  f.profiles[0].accountId = 'migrated-first';
  f.profiles[1].accountId = 'migrated-second';
  held.resolve(response({ ok: true, providers: 1, accounts: 2, added: 0, updated: 2, changedProfileIds: ['first', 'second'] }));
  await settle();
  assert.equal(f.w.document.activeElement.dataset.account, 'account:migrated-second');
  assert.equal(f.account('account:migrated-first').getAttribute('aria-checked'), 'true');
  assert.equal(f.bindings().length, 0);
});

test('missing switch receipts fail closed and post-switch refresh errors do not undo a confirmed binding', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.state.bind = async () => response({ ok: true });
  f.account('account:b').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'a-main');
  assert.match(f.feedback(), /切换本会话模型失败/);
  assert.equal(f.menu().style.display, 'flex');
  f.state.bind = null;
  f.state.read = async () => response({ error: 'unavailable' }, false);
  f.account('account:b').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'b-main');
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, 'Mix · 账号 b / gpt-6');
  assert.match(f.errors.at(-1), /刷新模型列表失败/);
  assert.equal(f.menu().style.display, 'none');
  assert.equal(f.w.picker.mutations(), 0);
});

test('a pending account does not leak when the visible session changes, even with the menu still open', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.account('account:c').click(); await settle();
  assert.equal(f.list().querySelector('[data-id]').dataset.id, 'c-small');
  await f.w.picker.show('current');
  assert.equal(f.list().querySelector('[aria-checked="true"]').dataset.id, 'a-main');
  assert.equal(f.list().querySelector('[data-action="accounts"] .model-selector-option-desc').textContent, '账号 a');
  assert.equal(f.bindings().length, 0);
});

test('deleting all profiles resets the open account level and clears the balance profile event', async t => {
  const f = await fixture(t);
  f.openChannel(); await f.enterAccounts();
  f.profiles.length = 0;
  await f.w.picker.refresh();
  assert.equal(f.menu().dataset.level, 'providers');
  assert.equal(f.list().children.length, 0);
  assert.equal(f.w.document.getElementById('modelSelectorBack').hidden, true);
  assert.equal(f.w.document.getElementById('modelSelector').disabled, true);
  assert.deepEqual(f.events.at(-1), { id: '', provider: '' });
});

test('same-name channels keep distinct endpoint, protocol and source routes while deduplicating exact duplicates', async t => {
  const base = { ...profile('route-a', 'shared'), baseURL: 'https://first.example/v1', apiMode: 'responses' };
  const profiles = [base,
    { ...base, id: 'route-copy' },
    { ...base, id: 'route-endpoint', baseURL: 'https://second.example/v1' },
    { ...base, id: 'route-protocol', apiMode: 'chat_completions' },
    { ...base, id: 'route-source', mixrouterProviderId: 'other-source' },
  ];
  const f = await fixture(t, profiles);
  f.w.picker.open(true);
  assert.equal(f.list().querySelectorAll('[data-provider]').length, 1, 'old provider-name grouping remains intact');
  assert.equal(f.list().querySelector('.model-selector-count').textContent, '4 个模型');
  f.list().querySelector('[data-provider="mix"]').click();
  assert.deepEqual([...f.list().querySelectorAll('[data-id]')].map(item => item.dataset.id), ['route-a', 'route-endpoint', 'route-protocol', 'route-source']);
  assert.match(f.list().querySelector('[data-id="route-endpoint"] .model-selector-option-desc').textContent, /Responses.*second\.example/);
  assert.match(f.list().querySelector('[data-id="route-protocol"] .model-selector-option-desc').textContent, /Chat.*first\.example/);
  assert.match(f.list().querySelector('[data-id="route-source"] .model-selector-option-desc').textContent, /other-source/);
  f.list().querySelector('[data-id="route-protocol"]').click(); await settle();
  assert.equal(f.bindings()[0].body.profileId, 'route-protocol', 'explicit model selection can change the protocol');
});

test('selecting an API key never silently substitutes a same-model endpoint, protocol or source', async t => {
  const base = { ...profile('a-main', 'a'), baseURL: 'https://first.example/v1', apiMode: 'responses' };
  const f = await fixture(t, [base,
    { ...base, id: 'b-endpoint', accountId: 'b', accountName: 'B', baseURL: 'https://second.example/v1' },
    { ...base, id: 'c-protocol', accountId: 'c', accountName: 'C', apiMode: 'chat_completions' },
    { ...base, id: 'd-source', accountId: 'd', accountName: 'D', mixrouterProviderId: 'different-source' },
  ]);
  f.openChannel(); await f.enterAccounts();
  for (const account of ['b', 'c', 'd']) {
    f.account('account:' + account).click(); await settle();
    assert.equal(f.bindings().length, 0);
    assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'a-main');
    assert.match(f.feedback(), /不同端点、协议或渠道来源.*当前会话未更改/);
    assert.equal(f.menu().dataset.level, 'models');
    await f.enterAccounts();
  }
});

test('legacy fallback never joins different routes and opaque local account ids keep the old label', async t => {
  const legacy = (id, model, baseURL) => ({ id, model, provider: 'openai', providerName: 'Mix', baseURL, name: 'Mix / ' + model });
  const f = await fixture(t, [legacy('old-one', 'one', 'https://one.example'), legacy('old-two', 'two', 'https://two.example')]);
  f.openChannel();
  assert.equal(f.list().querySelectorAll('[data-id]').length, 1);
  await f.enterAccounts();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 2);
  f.profiles[0].accountId = 'local:old-one'; f.profiles[1].accountId = 'local:old-two';
  await f.w.picker.refresh();
  assert.ok(f.account('account:local:old-one'));
  assert.equal(f.w.document.getElementById('modelSelectorLabel').textContent, 'Mix / one');
});

test('chatflow two-key sync remains incremental and HTTP busy feedback clearly leaves the key unchanged', async t => {
  const first = { ...profile('chatflow-first', 'one', 'gpt-6', 'chatflow'), baseURL: 'https://chatflow.example/v1', apiMode: 'responses' };
  const f = await fixture(t, [first, { ...first, id: 'chatflow-second', accountId: 'two', accountName: '第二账号' }]);
  f.openChannel('chatflow'); await f.enterAccounts();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 2);
  assert.match(f.list().querySelector('.model-selector-account-note').textContent, /增量导入.*保留本地旧账号.*删除或停用/);
  f.state.sync = async () => response({ ok: true, providers: 1, accounts: 1, added: 0, updated: 0, changedProfileIds: [] });
  f.list().querySelector('[data-action="sync-accounts"]').click(); await settle();
  assert.equal(f.list().querySelectorAll('[data-account]').length, 2, 'source counts are not a local deletion list');
  f.state.bind = async () => ({ ...response({ error: '请等待当前会话及子代理任务结束后再切换模型。' }, false), status: 409 });
  f.account('account:two').click(); await settle();
  assert.match(f.feedback(), /当前会话或其子代理正在执行任务，API Key 未切换/);
  assert.equal(f.account('account:one').getAttribute('aria-checked'), 'true');
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'chatflow-first');
  assert.equal(f.menu().style.display, 'flex');
  f.state.bind = null;
  f.account('account:two').click(); await settle();
  assert.equal(f.w.picker.session('visible').modelBinding.profileId, 'chatflow-second');
  assert.equal(f.w.picker.session('current').modelBinding.profileId, 'chatflow-first');
});

test('route descriptions never reflect URL credentials or query secrets', async t => {
  const base = { ...profile('safe', 'same'), baseURL: 'https://user:password@host.example/v1?api_key=secret' };
  const f = await fixture(t, [base, { ...base, id: 'other-mode', apiMode: 'responses' }]);
  f.openChannel();
  assert.doesNotMatch(f.list().textContent, /password|api_key|secret|user:/);
  assert.match(f.list().querySelector('[data-id="safe"]').title, /host\.example\/v1/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

async function fixture(t) {
  const dom = new JSDOM(fs.readFileSync('src/renderer/index.html', 'utf8'), { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  require('./helpers/install-i18n')(w);
  const profiles = [
    { id: 'omniai-astra', providerName: 'Omniai', provider: 'openai', model: 'gpt-6-astra', name: 'Omniai / gpt-6-astra' },
    { id: 'omniai-sol', providerName: 'Omniai', provider: 'openai', model: 'gpt-6.1-sol', name: 'Omniai / gpt-6.1-sol' },
    { id: 'chatflow', providerName: 'chatflow', provider: 'openai', model: 'gpt-6.2-sol', name: 'chatflow / gpt-6.2-sol' },
    { id: 'mazai', providerName: 'Mazai', provider: 'openai', model: 'glm-5.3', name: 'Mazai / glm-5.3' },
    { id: 'casa', providerName: 'Casa', provider: 'openai', model: 'gpt-6-astra', name: 'Casa / gpt-6-astra' },
    { id: 'wududu', providerName: 'wududu', provider: 'openai', model: 'deepseek-v4-1-flash-1017', name: 'wududu / deepseek-v4-1-flash-1017' },
  ];
  const calls = [];
  w.fetch = async (url, options) => {
    calls.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : null });
    if (options?.method === 'PUT') {
      return { ok: true, json: async () => ({ session: { id: 'session', modelBinding: { profileId: JSON.parse(options.body).profileId } } }) };
    }
    return { ok: true, json: async () => ({ profiles, activeProfileId: 'omniai-sol', thinkingLevel: 'max' }) };
  };
  w.eval(`
    const API_BASE = '';
    const THINKING_LEVELS = { off: {}, low: {}, medium: {}, high: {}, xhigh: {}, max: {}, ultra: {} };
    let currentSessionId = 'session', visibleSessionId = 'session', isProcessing = false, currentThinkingLevel = 'max';
    let sessionsCache = [
      { id: 'session', modelBinding: { profileId: 'omniai-sol' } },
      { id: 'other', modelBinding: { profileId: 'casa' } },
      { id: 'blank', modelSelectionRequired: true },
    ];
    const escapeHtml = value => {
      const span = document.createElement('span'); span.textContent = value; return span.innerHTML;
    };
    function addError(message) { window.lastError = message; }
    ${fs.readFileSync('src/renderer/services/ModelProfiles.js', 'utf8')}
    applyThinkingLevelUI = level => { currentThinkingLevel = level; };
    applyContextCompactionUI = () => {};
    window.picker = {
      refresh: refreshModelSelector,
      open: setModelMenuOpen,
      busy: value => { isProcessing = value; },
      selected: () => sessionsCache[0].modelBinding.profileId,
      showSession: async id => { visibleSessionId = id; await refreshModelSelector(); },
    };
    initModelSelectorControl();
  `);
  await w.picker.refresh();
  return { w, profiles, calls, list: () => w.document.getElementById('modelSelectorList') };
}

test('opening lists channels, then only the chosen channel models, without selecting a model early', async t => {
  const { w, calls, list } = await fixture(t);
  w.picker.open(true);
  assert.equal(list().children.length, 5);
  assert.equal(list().getAttribute('role'), 'menu');
  assert.equal(list().querySelectorAll('[data-id]').length, 0);
  assert.equal(list().querySelector('.is-active').dataset.provider, 'omniai');
  list().querySelector('[data-provider="omniai"]').click();
  assert.equal(w.document.getElementById('modelSelectorMenu').style.display, 'flex');
  assert.equal(w.document.getElementById('modelSelectorHeading').textContent, 'Omniai');
  assert.equal(list().getAttribute('role'), 'menu');
  assert.deepEqual([...list().querySelectorAll('.model-selector-option-title')].map(el => el.textContent), ['API Key', 'gpt-6-astra', 'gpt-6.1-sol']);
  assert.equal(list().querySelector('[aria-checked="true"]').dataset.id, 'omniai-sol');
  assert.equal(calls.some(call => call.method === 'PUT'), false, 'opening a channel must never change the conversation model');
  w.document.getElementById('modelSelectorBack').click();
  assert.equal(list().children.length, 5);
  assert.equal(w.document.activeElement.dataset.provider, 'omniai');
});

test('the exact profile is selected even when two channels share a model id', async t => {
  const { w, calls, list } = await fixture(t);
  w.picker.open(true);
  list().querySelector('[data-provider="casa"]').click();
  list().querySelector('[data-id="casa"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.picker.selected(), 'casa');
  assert.deepEqual(calls.find(call => call.method === 'PUT').body, { profileId: 'casa' });
  assert.equal(w.document.getElementById('modelSelectorLabel').textContent, 'Casa / gpt-6-astra');
  assert.equal(w.document.getElementById('modelSelectorMenu').style.display, 'none');
});

test('refresh preserves the channel and focus, and removing that channel returns to the provider list', async t => {
  const { w, profiles, list } = await fixture(t);
  w.picker.open(true);
  list().querySelector('[data-provider="omniai"]').click();
  const refresh = w.document.getElementById('modelSelectorRefresh');
  refresh.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.document.getElementById('modelSelectorHeading').textContent, 'Omniai');
  assert.equal(list().children.length, 3);
  assert.equal(w.document.activeElement, refresh);
  assert.equal(w.document.getElementById('modelSelectorMenu').style.display, 'flex');
  profiles.splice(0, 2);
  await w.picker.refresh();
  assert.equal(w.document.getElementById('modelSelectorHeading').textContent, '渠道');
  assert.equal(list().children.length, 4);
  assert.equal(w.document.getElementById('modelSelectorBack').hidden, true);
});

test('keyboard navigation goes into and back out of a provider; a busy conversation keeps its model', async t => {
  const { w, calls, list } = await fixture(t);
  const key = value => w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: value, bubbles: true }));
  w.picker.open(true);
  key('ArrowRight');
  assert.equal(w.document.activeElement.dataset.id, 'omniai-sol');
  key('ArrowUp');
  assert.equal(w.document.activeElement.dataset.id, 'omniai-astra');
  key('Escape');
  assert.equal(w.document.activeElement.dataset.provider, 'omniai');
  assert.equal(w.document.getElementById('modelSelectorMenu').style.display, 'flex');
  w.picker.busy(true);
  list().querySelector('[data-provider="casa"]').click();
  list().querySelector('[data-id="casa"]').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.picker.selected(), 'omniai-sol');
  assert.equal(calls.some(call => call.method === 'PUT'), false);
  assert.match(w.lastError, /正在执行/);
});

test('provider highlighting follows the visible session and stays empty for an unbound chat', async t => {
  const { w, list } = await fixture(t);
  await w.picker.showSession('other');
  w.picker.open(true);
  assert.equal(list().querySelector('.is-active').dataset.provider, 'casa');
  list().querySelector('[data-provider="casa"]').click();
  assert.equal(list().querySelector('[aria-checked="true"]').dataset.id, 'casa');
  await w.picker.showSession('blank');
  assert.equal(list().querySelectorAll('.is-active').length, 0);
  assert.equal(w.document.getElementById('modelSelectorLabel').textContent, '请选择模型');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate } = require('node:timers/promises');
const { JSDOM } = require('jsdom');

const renderer = path.join(__dirname, '../src/renderer');
const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
const fields = ['fastModeDefault', 'imageCompressionEnabled', 'imageHistoryUserTurns', 'subAgentProfileId'];

function createUI(t, overrides = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const window = dom.window;
  const state = {
    profiles: Array.from({ length: 27 }, (_, index) => ({
      id: 'profile-' + index,
      name: 'Profile ' + index,
      provider: index % 2 ? 'anthropic' : 'openai',
      model: index % 2 ? 'claude-opus-4' : 'gpt-6',
      supportsFastMode: index === 0,
      apiKey: 'FIXTURE-SECRET-NEVER-RENDER',
    })),
    activeProfileId: 'profile-0',
    ...overrides,
  };
  const calls = [];
  const errors = [];
  let rejection = false;
  let pause;
  let blocked = false;
  window.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method, body });
    if (url === '/api/profiles') {
      if (method === 'PUT') {
        if (blocked) await new Promise(resolve => { pause = resolve; });
        if (rejection) return { ok: false, status: 400, json: async () => ({ error: 'Fixture rejected' }) };
        Object.assign(state, body);
        return { ok: true, json: async () => ({ ok: true }) };
      }
      return { ok: true, json: async () => structuredClone(state) };
    }
    assert.equal(url, '/api/vision-profile');
    return { ok: true, json: async () => ({
      profiles: state.profiles.map(profile => ({ ...profile, eligible: profile.visionCapability === 'native' })),
      visionProfileId: state.visionProfileId || '',
    }) };
  };
  window.addError = message => errors.push(message);
  window.escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
  window.uiIcon = () => '';
  window.eval(`var API_BASE = '', currentThinkingLevel = 'max';
    var sessionsCache = [{ id: 'main', modelBinding: { profileId: 'profile-0' } }];
    var visibleSessionId = 'main', currentSessionId = 'main', isProcessing = false;`);
  for (const file of ['I18nUi.js', 'I18nUiPanels.js', 'I18n.js', 'ProviderLogos.js', 'ModelProfiles.js']) {
    window.eval(fs.readFileSync(path.join(renderer, 'services', file), 'utf8'));
  }
  window.eval(`applyThinkingLevelUI = () => {}; applyContextCompactionUI = () => {};
    initThinkingLevelControl = () => {}; initContextCompactionControl = () => {};`);
  window.initModelProfilesModule();
  const control = id => window.document.getElementById(id);
  async function change(id, value) {
    const element = control(id);
    if (element.type === 'checkbox') element.checked = value;
    else element.value = String(value);
    element.dispatchEvent(new window.Event('change', { bubbles: true }));
    await setImmediate();
  }
  return {
    window, state, calls, errors, control, change,
    rejectSaves: () => { rejection = true; },
    pauseSaves: () => { blocked = true; },
    releaseSave: () => pause(),
    writes: () => calls.filter(call => call.method === 'PUT'),
  };
}

test('four settings load defaults, with an independent child selector in model access', async t => {
  const ui = createUI(t);
  assert.equal(fields.every(id => ui.control(id).disabled), true);
  await ui.window.loadSettings();
  assert.equal(ui.control('fastModeDefault').checked, true);
  assert.equal(ui.control('imageCompressionEnabled').checked, true);
  assert.equal(ui.window.imageCompressionEnabled, true);
  assert.equal(ui.control('imageHistoryUserTurns').value, '1');
  assert.equal(ui.control('subAgentProfileId').value, '');
  assert.equal(fields.every(id => !ui.control(id).disabled), true);
  const select = ui.control('subAgentProfileId');
  assert.equal(select.closest('.settings-card').querySelector('h2').textContent, '模型接入');
  assert.equal(select.closest('details'), null);
  assert.equal(select.options.length, 28);
  assert.equal(select.options[0].value, '');
  assert.equal(select.options[0].text, '跟随主模型');
  assert.equal(select.options[1].text, 'Profile 0 / openai / gpt-6');
  assert.equal(ui.window.document.querySelectorAll('.profile-card').length, 27);
  assert.equal(ui.writes().length, 0);
});

test('GET preserves explicit false, zero and child selection without rendering keys or profile HTML', async t => {
  const ui = createUI(t, {
    fastModeDefault: false, imageCompressionEnabled: false,
    imageHistoryUserTurns: 0, subAgentProfileId: 'profile-1',
  });
  ui.state.profiles[1].name = '<img src=x onerror=alert(1)>';
  await ui.window.loadSettings();
  assert.equal(ui.control('fastModeDefault').checked, false);
  assert.equal(ui.control('imageCompressionEnabled').checked, false);
  assert.equal(ui.window.imageCompressionEnabled, false);
  assert.equal(ui.control('imageHistoryUserTurns').value, '0');
  const select = ui.control('subAgentProfileId');
  assert.equal(select.value, 'profile-1');
  assert.equal(select.selectedOptions[0].text, '<img src=x onerror=alert(1)> / anthropic / claude-opus-4');
  assert.equal(select.querySelector('img'), null);
  assert.equal(ui.window.document.getElementById('view-settings').innerHTML.includes('FIXTURE-SECRET-NEVER-RENDER'), false);
});

test('native multimodal profiles show their saved capability without an unnecessary fallback selector', async t => {
  const ui = createUI(t);
  for (const profile of ui.state.profiles) profile.visionCapability = 'native';
  const before = structuredClone(ui.state);
  await ui.window.loadSettings();
  assert.equal(ui.control('visionFallbackRow').hidden, true);
  const labels = ui.window.document.querySelectorAll('.profile-vision-capability');
  assert.equal(labels.length, 27);
  assert.ok([...labels].every(label => label.textContent === '原生多模态'));
  assert.deepEqual(ui.state, before);
  assert.equal(ui.writes().length, 0);

  ui.state.profiles[0].visionCapability = 'text';
  await ui.window.loadSettings();
  assert.equal(ui.control('visionFallbackRow').hidden, false);
  assert.equal(ui.control('visionProfileSelect').selectedOptions[0].textContent, '未配置备用模型');
  assert.equal(ui.window.document.querySelectorAll('.profile-vision-capability').length, 26);

  ui.state.profiles[0].visionCapability = 'native';
  ui.state.visionProfileId = 'profile-1';
  await ui.window.loadSettings();
  assert.equal(ui.control('visionFallbackRow').hidden, false);
  assert.equal(ui.control('visionProfileSelect').value, 'profile-1');
  assert.equal(ui.writes().length, 0);
});

test('changes persist via partial PUT and GET; selecting or inheriting a child leaves the main model alone', async t => {
  const ui = createUI(t);
  await ui.window.loadSettings();
  await ui.window.refreshModelSelector();
  const mainLabel = ui.control('modelSelectorLabel').textContent;
  const changes = [
    ['fastModeDefault', false], ['imageCompressionEnabled', false],
    ['imageHistoryUserTurns', 0], ['subAgentProfileId', 'profile-26'],
    ['subAgentProfileId', ''], ['imageHistoryUserTurns', 3],
    ['imageCompressionEnabled', true], ['fastModeDefault', true],
  ];
  for (const [key, value] of changes) {
    await ui.change(key, value);
    assert.deepEqual(ui.writes().at(-1).body, { [key]: value });
    assert.equal(ui.calls.at(-1).method, 'GET');
    assert.equal(ui.calls.at(-1).url, '/api/profiles');
    assert.equal(ui.state[key], value);
    assert.equal(ui.state.activeProfileId, 'profile-0');
    assert.equal(ui.window.activeSessionProfile().id, 'profile-0');
    assert.equal(ui.control('modelSelectorLabel').textContent, mainLabel);
    assert.equal(ui.control('subAgentProfileId').options.length, 28);
    assert.equal(ui.window.imageCompressionEnabled, ui.state.imageCompressionEnabled !== false);
    assert.equal(ui.writes().at(-1).body.apiKey, undefined);
  }
  const reloaded = createUI(t, ui.state);
  await reloaded.window.loadSettings();
  assert.equal(reloaded.control('imageHistoryUserTurns').value, '3');
  assert.equal(reloaded.control('imageCompressionEnabled').checked, true);
  assert.equal(reloaded.control('fastModeDefault').checked, true);
  assert.equal(reloaded.control('subAgentProfileId').value, '');
  assert.deepEqual(ui.errors, []);
});

test('image history rejects empty, negative, fractional and unsafe counts without sending a PUT', async t => {
  const ui = createUI(t);
  await ui.window.loadSettings();
  for (const value of ['', '-1', '1.5', '9007199254740992']) {
    await ui.change('imageHistoryUserTurns', value);
    assert.equal(ui.writes().length, 0, value);
  }
  await ui.change('imageHistoryUserTurns', 0);
  assert.deepEqual(ui.writes()[0].body, { imageHistoryUserTurns: 0 });
});

test('failed saves restore controls and compression state, show an error and unlock the fields', async t => {
  const ui = createUI(t);
  await ui.window.loadSettings();
  ui.rejectSaves();
  await ui.change('imageCompressionEnabled', false);
  assert.equal(ui.control('imageCompressionEnabled').checked, true);
  assert.equal(ui.window.imageCompressionEnabled, true);
  await ui.change('subAgentProfileId', 'profile-1');
  assert.equal(ui.control('subAgentProfileId').value, '');
  assert.equal(ui.errors.length, 2);
  assert.match(ui.errors[0], /Fixture rejected/);
  assert.equal(fields.every(id => !ui.control(id).disabled), true);
  assert.equal(ui.state.activeProfileId, 'profile-0');
});

test('pending saves disable all four fields until the server round trip completes', async t => {
  const ui = createUI(t);
  await ui.window.loadSettings();
  ui.pauseSaves();
  await ui.change('imageCompressionEnabled', false);
  assert.equal(fields.every(id => ui.control(id).disabled), true);
  assert.equal(ui.window.imageCompressionEnabled, true);
  ui.releaseSave();
  await setImmediate();
  assert.equal(fields.every(id => !ui.control(id).disabled), true);
  assert.equal(ui.window.imageCompressionEnabled, false);
  assert.equal(ui.control('imageCompressionEnabled').checked, false);
});

test('profile refresh reuses the current list, preserves the chosen child, and loads compression before capture', async t => {
  const ui = createUI(t, { subAgentProfileId: 'profile-1' });
  await ui.window.loadSettings();
  ui.state.profiles.pop();
  ui.state.profiles[1].name = 'Renamed child';
  await ui.window.renderProfileList();
  assert.equal(ui.control('subAgentProfileId').options.length, 27);
  assert.equal(ui.control('subAgentProfileId').value, 'profile-1');
  assert.match(ui.control('subAgentProfileId').selectedOptions[0].text, /^Renamed child \/ anthropic \/ claude-opus-4$/);
  const scripts = Array.from(ui.window.document.scripts, script => script.getAttribute('src'));
  assert.equal(scripts.filter(src => src === 'services/ImageCompression.js').length, 1);
  for (const consumer of ['services/ScreenshotCapture.js', 'app.js']) {
    assert.ok(scripts.indexOf('services/ImageCompression.js') < scripts.indexOf(consumer));
  }
  assert.ok(scripts.indexOf('services/ModelProfiles.js') < scripts.indexOf('services/ImageCompression.js'));
});

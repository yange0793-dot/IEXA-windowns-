'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

async function fixture(t, route) {
  const dom = new JSDOM('<textarea id="chatInput"></textarea><aside id="agents"></aside>', {
    url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const window = dom.window;
  require('./helpers/install-i18n')(window);
  window.eval(fs.readFileSync(path.join(__dirname, '../src/renderer/services/SubAgentView.js'), 'utf8'));
  const record = { id: 'route-child', rootSessionId: 'route-root', parentId: 'route-root',
    nickname: 'Child', status: 'running', revision: 1, depth: 1, prompt: 'Local fixture',
    output: '', pendingCount: 0, messages: [], ...route };
  const requests = [];
  const view = window.IexaSubAgentView.create(window.document.getElementById('agents'), {
    fetch: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, json: async () => url.includes('/route-child?') ? { agent: record } : { agents: [record] } };
    },
  });
  t.after(() => { view.dispose(); window.close(); });
  view.session('route-root');
  await view.refresh();
  await view.open('route-child');
  return { window, view, record, requests };
}

test('child inspector displays selected profile, provider and model as inert route names', async t => {
  const name = 'Child <img src=x onerror="invalid()">';
  const f = await fixture(t, { profileName: name, provider: 'child-provider', model: 'same-model' });
  const meta = f.window.document.querySelector('.subagent-meta');
  assert.equal(meta.textContent, '运行中 · ' + name + ' / child-provider / same-model');
  assert.equal(meta.children.length, 0);
  assert.equal(f.window.document.querySelector('img, script, [onerror]'), null);
  assert.ok(f.requests.every(request => !request.init));
  assert.ok(f.requests.every(request => request.url.includes('sessionId=route-root')));
  f.view.event({ sessionId: 'route-root', agent: { ...f.record, revision: 2, profileName: 'Renamed child' } });
  assert.equal(meta.textContent, '运行中 · Renamed child / child-provider / same-model');
});

test('legacy saved child without profile or provider still shows its model cleanly', async t => {
  const f = await fixture(t, { model: 'legacy-model' });
  assert.equal(f.window.document.querySelector('.subagent-meta').textContent, '运行中 · legacy-model');
  assert.equal(f.window.document.querySelector('dialog').open, true);
});

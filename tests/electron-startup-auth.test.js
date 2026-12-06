const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../electron-entry.js'), 'utf8');
const startup = source.slice(source.indexOf('// ---- Start the backend server ----'),
  source.indexOf('// ---- Create Window ----'));

function fixture(writeCookie) {
  const credentials = { cookieName: 'iexa_desktop_session_19840', token: 'fixture-only' };
  const ownedServer = { close() {} };
  const writes = [];
  const publications = [];
  const pendingTimers = new Set();
  const context = vm.createContext({
    __dirname: '/fixture', path, PORT: 19840, LOOPBACK_HOST: '127.0.0.1', server: null,
    app: {}, console: { log() {}, warn() {}, error() {} },
    workspaceFile: name => path.join('/workspace', name),
    session: { defaultSession: { cookies: { set(cookie) {
      writes.push(cookie);
      return writeCookie(writes.length, cookie);
    } } } },
    require(file) {
      if (file.endsWith('local-agent-endpoint.cjs')) {
        return { publishAgentEndpoint: value => publications.push(value) };
      }
      return {
        startServer: async () => ownedServer,
        getServerCredentials: () => credentials,
      };
    },
    setTimeout(callback, delay) {
      assert.equal(delay, 10000);
      const timer = setImmediate(() => { pendingTimers.delete(timer); callback(); });
      pendingTimers.add(timer);
      return timer;
    },
    clearTimeout(timer) { pendingTimers.delete(timer); clearImmediate(timer); },
  });
  vm.runInContext(startup, context);
  return { context, writes, publications, ownedServer, pendingTimers };
}

test('startup authenticates before publishing its local endpoint', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => { release = resolve; }));
  const started = f.context.startBackendServer();
  await Promise.resolve();
  assert.equal(f.context.server, f.ownedServer, 'shutdown owns the server while authentication is pending');
  assert.equal(f.publications.length, 0);
  release();
  await started;
  assert.equal(f.writes.length, 1);
  assert.equal(f.publications.length, 1);
  assert.equal(f.writes[0].httpOnly, true);
  assert.equal(f.writes[0].sameSite, 'strict');
  assert.equal(f.pendingTimers.size, 0);
});

test('a stalled first cookie write is retried with the same server credential', async () => {
  const f = fixture(attempt => attempt === 1 ? new Promise(() => {}) : Promise.resolve());
  await f.context.startBackendServer();
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes[0], f.writes[1]);
  assert.equal(f.publications.length, 1);
  assert.equal(f.pendingTimers.size, 0);
});

test('repeated stalls fail startup without publishing a usable endpoint', async () => {
  const f = fixture(() => new Promise(() => {}));
  await assert.rejects(f.context.startBackendServer(), /Desktop session initialization timed out/);
  assert.equal(f.writes.length, 2);
  assert.equal(f.publications.length, 0);
  assert.equal(f.context.server, f.ownedServer);
  assert.equal(f.pendingTimers.size, 0);
});

test('cookie errors remain visible and are not retried', async () => {
  const f = fixture(() => Promise.reject(new Error('cookie store failed')));
  await assert.rejects(f.context.startBackendServer(), /cookie store failed/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.publications.length, 0);
  assert.equal(f.pendingTimers.size, 0);
});

test('macOS activation cannot open an unauthenticated window during startup', () => {
  let activate;
  let windows = 0;
  let created = 0;
  const context = vm.createContext({
    backendReady: false,
    app: { on(_event, callback) { activate = callback; } },
    BrowserWindow: { getAllWindows: () => Array(windows).fill({}) },
    createWindow() { created++; windows++; },
  });
  const begin = source.indexOf("app.on('activate',");
  vm.runInContext(source.slice(begin, source.indexOf("\napp.on('before-quit'", begin)), context);
  activate();
  assert.equal(created, 0);
  context.backendReady = true;
  activate();
  activate();
  assert.equal(created, 1);
});

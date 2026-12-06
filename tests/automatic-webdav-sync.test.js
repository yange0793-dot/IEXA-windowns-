'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { AutomaticSync } = require('../dist/main/webdav/AutomaticSync');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('requests run asynchronously and coalesce into serial tails without losing new work', async t => {
  const gates = Array.from({ length: 3 }, deferred);
  let calls = 0, active = 0, maxActive = 0;
  const automatic = new AutomaticSync({
    enabled: () => true,
    sync: async () => {
      const index = calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        assert.ok(index < gates.length, 'no unsolicited retry');
        await gates[index].promise;
        return { ok: true };
      } finally { active--; }
    },
  });
  t.after(async () => {
    automatic.close();
    for (const gate of gates) gate.resolve();
    await automatic.idle();
  });
  automatic.request();
  assert.equal(calls, 0, 'the sync callback does not run inside request');
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(automatic.status(), { running: true, pending: false });
  let settled = false;
  const idle = automatic.idle().then(() => { settled = true; });
  for (let index = 0; index < 12; index++) automatic.request();
  assert.equal(automatic.status().pending, true);
  assert.equal(calls, 1);
  gates[0].resolve();
  await tick();
  assert.equal(calls, 2, 'all requests during the first run make one tail');
  assert.equal(settled, false);
  assert.equal(automatic.status().pending, false);
  for (let index = 0; index < 12; index++) automatic.request();
  gates[1].resolve();
  await tick();
  assert.equal(calls, 3, 'requests during the tail retain another tail');
  assert.equal(settled, false);
  gates[2].resolve();
  await idle;
  await tick();
  assert.equal(calls, 3);
  assert.equal(maxActive, 1);
  assert.equal(automatic.status().running, false);
  assert.equal(automatic.status().pending, false);
  assert.ok(Number.isFinite(automatic.status().lastCompletedAt));
});

test('disabled requests and queued work disabled before execution never sync', async t => {
  const first = deferred();
  let enabled = false, calls = 0;
  const automatic = new AutomaticSync({
    enabled: () => enabled,
    sync: async () => {
      calls++;
      if (calls === 1) await first.promise;
      return { ok: true };
    },
  });
  t.after(async () => { automatic.close(); first.resolve(); await automatic.idle(); });
  automatic.request();
  await automatic.idle();
  assert.equal(calls, 0);
  assert.deepEqual(automatic.status(), { running: false, pending: false });
  enabled = true;
  automatic.request();
  enabled = false;
  await automatic.idle();
  assert.equal(calls, 0, 'the switch is checked again before starting');
  enabled = true;
  automatic.request();
  await tick();
  assert.equal(calls, 1);
  automatic.request();
  enabled = false;
  first.resolve();
  await automatic.idle();
  assert.equal(calls, 1, 'a disabled tail is discarded');
  assert.equal(automatic.status().pending, false);
  enabled = true;
  automatic.request();
  await automatic.idle();
  assert.equal(calls, 2);
});

test('returned and thrown failures stay failed, hide secrets and recover only on a new request', async () => {
  const secret = 'synthetic-private-token-481';
  const original = new Error(`https://private:${secret}@dav.invalid/ Authorization: Bearer ${secret}`);
  const errors = [];
  let calls = 0;
  const automatic = new AutomaticSync({
    enabled: () => true,
    sync: async () => {
      calls++;
      await tick();
      if (calls === 1 || calls === 4) return { ok: false, error: original.message };
      if (calls === 2) throw original;
      return { ok: true };
    },
    onError: error => { errors.push(error); },
  });
  for (let attempt = 1; attempt <= 2; attempt++) {
    automatic.request();
    await automatic.idle();
    await tick();
    assert.equal(calls, attempt, 'failure does not schedule its own retry');
    const status = automatic.status();
    assert.equal(status.running, false);
    assert.equal(status.pending, false);
    assert.equal(status.lastCompletedAt, undefined);
    assert.ok(status.lastError);
    const reported = errors[attempt - 1];
    assert.ok(reported instanceof Error);
    assert.notEqual(reported, original);
    assert.equal(reported.cause, undefined);
    assert.equal(reported.message, status.lastError);
    assert.ok(!`${JSON.stringify(status)}\n${reported.stack}`.includes(secret));
    assert.doesNotMatch(reported.message, /dav\.invalid|Authorization|Bearer/);
  }
  const before = Date.now();
  automatic.request();
  assert.ok(automatic.status().lastError, 'a retry remains failed until it actually succeeds');
  await automatic.idle();
  assert.equal(calls, 3);
  assert.equal(errors.length, 2);
  assert.equal(automatic.status().lastError, undefined);
  assert.ok(automatic.status().lastCompletedAt >= before);
  const completedAt = automatic.status().lastCompletedAt;
  automatic.request();
  await automatic.idle();
  assert.equal(calls, 4);
  assert.equal(errors.length, 3);
  assert.equal(automatic.status().lastCompletedAt, completedAt, 'a later failure preserves the last successful completion');
  assert.ok(automatic.status().lastError);
});

test('a failure and a throwing error observer do not drop an already requested tail', async t => {
  const first = deferred();
  const errors = [];
  let calls = 0, reports = 0;
  const automatic = new AutomaticSync({
    enabled: () => true,
    sync: async () => {
      calls++;
      if (calls === 1) { await first.promise; throw new Error('private-transport-value'); }
      return { ok: true };
    },
    onError: error => {
      reports++;
      errors.push(error);
      throw new Error('private-observer-value');
    },
  });
  t.after(async () => { automatic.close(); first.resolve(); await automatic.idle(); });
  automatic.request();
  await tick();
  automatic.request();
  first.resolve();
  await automatic.idle();
  await tick();
  assert.equal(calls, 2);
  assert.equal(reports, 1);
  assert.doesNotMatch(errors[0].message, /private-transport-value|private-observer-value/);
  assert.equal(automatic.status().lastError, undefined);
  assert.ok(automatic.status().lastCompletedAt);
});

test('rejected asynchronous error observers do not produce unhandled rejections', async () => {
  const automatic = new AutomaticSync({
    enabled: () => true,
    sync: async () => ({ ok: false, error: 'private-sync-value' }),
    onError: async () => { await tick(); throw new Error('private-observer-value'); },
  });
  automatic.request();
  await automatic.idle();
  await tick();
  await tick();
  assert.ok(automatic.status().lastError);
  assert.equal(automatic.status().lastCompletedAt, undefined);
});

test('close drops queued work while allowing the active external request to settle', async t => {
  const first = deferred();
  let calls = 0;
  const automatic = new AutomaticSync({
    enabled: () => true,
    sync: async () => { calls++; await first.promise; return { ok: true }; },
  });
  t.after(async () => { automatic.close(); first.resolve(); await automatic.idle(); });
  automatic.request();
  await tick();
  automatic.request();
  assert.equal(automatic.status().pending, true);
  automatic.close();
  automatic.request();
  assert.equal(automatic.status().running, true);
  assert.equal(automatic.status().pending, false);
  let settled = false;
  const idle = automatic.idle().then(() => { settled = true; });
  await tick();
  assert.equal(settled, false, 'close does not abort the external request');
  first.resolve();
  await idle;
  assert.equal(calls, 1);
  assert.equal(automatic.status().running, false);
});

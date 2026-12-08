'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SERVICE = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'renderer', 'services', 'ImageCompression.js'),
  'utf8',
);

function dataUrl(type, size, fill = 65) {
  return `data:${type};base64,${Buffer.alloc(size, fill).toString('base64')}`;
}

function fixture(t, options = {}) {
  const state = {
    width: options.width || 640,
    height: options.height || 360,
    requested: [],
    draw: [],
    contextOptions: [],
    source: null,
  };

  class FakeImage {
    constructor() {
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.width = 0;
      this.height = 0;
    }

    set src(value) {
      this._src = value;
      this.naturalWidth = state.width;
      this.naturalHeight = state.height;
      this.width = state.width;
      this.height = state.height;
      this.source = value;
      queueMicrotask(() => this.onload?.());
    }

    get src() {
      return this._src;
    }
  }

  class FakeBlob {
    constructor(type, size) {
      this.type = type;
      this.size = size;
      this.bytes = Buffer.alloc(size, 7);
    }
  }

  class FakeFileReader {
    readAsDataURL(blob) {
      this.result = `data:${blob.type};base64,${blob.bytes.toString('base64')}`;
      queueMicrotask(() => this.onload?.());
    }
  }

  class FakeCanvas {
    constructor() {
      this.width = 0;
      this.height = 0;
      this.context = {
        drawImage: (...args) => state.draw.push(args),
      };
    }

    getContext(type, options) {
      state.contextOptions.push({ type, options });
      return this.context;
    }

    toBlob(callback, type, quality) {
      state.requested.push({ type, quality, width: this.width, height: this.height });
      if (options.encoderError) throw new Error('encoder unavailable');
      callback(new FakeBlob(type, options.compressedSize ?? 100));
    }
  }

  const sandbox = {
    console,
    queueMicrotask,
    Image: FakeImage,
    FileReader: FakeFileReader,
    document: { createElement: (tag) => tag === 'canvas' ? new FakeCanvas() : new FakeImage() },
    imageCompressionEnabled: options.enabled,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SERVICE, sandbox, { filename: 'ImageCompression.js' });
  t.after(() => vm.runInContext('delete globalThis.IexaImageCompression', sandbox));
  return { api: sandbox.IexaImageCompression, state, sandbox };
}

test('replaces smaller JPEG/WebP encodings without resizing or changing attachment fields', async (t) => {
  for (const type of ['image/jpeg', 'image/webp']) {
    const { api, state } = fixture(t, { compressedSize: 100 });
    const original = {
      dataUrl: dataUrl(type, 240),
      type,
      name: `upload.${type === 'image/jpeg' ? 'jpg' : 'webp'}`,
      size: 240,
    };

    const optimized = await api.optimize(original);

    assert.notStrictEqual(optimized, original);
    assert.equal(optimized.type, original.type);
    assert.equal(optimized.name, original.name);
    assert.equal(optimized.size, 100);
    assert.match(optimized.dataUrl, new RegExp(`^data:${type};base64,`));
    assert.deepEqual(state.requested, [{
      type,
      quality: 0.82,
      width: 640,
      height: 360,
    }]);
    assert.deepEqual(state.draw[0].slice(1), [0, 0, 640, 360], 'canvas draw keeps the decoded dimensions');
  }
});

test('compresses screenshot PNG only when the native PNG bytes are smaller and keeps alpha-capable canvas', async (t) => {
  const { api, state } = fixture(t, { compressedSize: 120 });
  const original = {
    dataUrl: dataUrl('image/png', 300),
    type: 'image/png',
    name: 'screenshot.png',
    size: 300,
  };

  const optimized = await api.optimize(original);

  assert.equal(optimized.type, 'image/png');
  assert.equal(optimized.name, 'screenshot.png');
  assert.equal(optimized.size, 120);
  assert.match(optimized.dataUrl, /^data:image\/png;base64,/);
  assert.equal(state.requested[0].quality, undefined);
  assert.equal(state.contextOptions[0].type, '2d');
  assert.equal(state.contextOptions[0].options.alpha, true);
});

test('never replaces with equal-or-larger bytes, and preserves the original on unsupported or encoder failure', async (t) => {
  const equal = fixture(t, { compressedSize: 240 });
  const original = {
    dataUrl: dataUrl('image/jpeg', 240),
    type: 'image/jpeg',
    name: 'photo.jpg',
    size: 240,
  };
  assert.strictEqual(await equal.api.optimize(original), original);

  const unsupported = fixture(t, { compressedSize: 20 });
  const gif = { ...original, dataUrl: dataUrl('image/gif', 240), type: 'image/gif', name: 'animated.gif' };
  assert.strictEqual(await unsupported.api.optimize(gif), gif);

  const failed = fixture(t, { compressedSize: 20, encoderError: true });
  assert.strictEqual(await failed.api.optimize(original), original);
});

test('defaults to enabled but the global switch returns the untouched attachment', async (t) => {
  const { api, sandbox, state } = fixture(t, { compressedSize: 40 });
  const original = {
    dataUrl: dataUrl('image/webp', 100),
    type: 'image/webp',
    name: 'capture.webp',
    size: 100,
  };

  assert.equal(sandbox.imageCompressionEnabled, undefined);
  const compressed = await api.optimize(original);
  assert.equal(compressed.size, 40);

  sandbox.imageCompressionEnabled = false;
  assert.strictEqual(await api.optimize(original), original);
  assert.equal(state.requested.length, 1, 'disabled mode does not invoke native encoding');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const renderer = path.resolve(__dirname, '../src/renderer');
const app = fs.readFileSync(path.join(renderer, 'app.js'), 'utf8');
const compression = fs.readFileSync(path.join(renderer, 'services/ImageCompression.js'), 'utf8');
const screenshot = fs.readFileSync(path.join(renderer, 'services/ScreenshotCapture.js'), 'utf8');
const MIB = 1024 * 1024;

function section(first, last) {
  const start = app.indexOf(first);
  const end = app.indexOf(last, start);
  assert.ok(start >= 0 && end > start, 'execute the actual renderer attachment functions');
  return app.slice(start, end);
}

function harness(t, options = {}) {
  const dom = new JSDOM(`
    <div class="chat-input-area"><textarea id="chatInput"></textarea></div>
    <button id="attachBtn"></button><input id="attachInput" type="file" multiple>
    <div id="attachPreview"></div>
  `, { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  const context = dom.getInternalVMContext();
  const state = { calls: [], encodings: [], errors: [], ingestions: [], pendingEncodings: [], reads: [] };
  const width = 640;
  const height = 360;
  Object.assign(window, {
    innerWidth: width,
    innerHeight: height,
    chatInput: window.document.getElementById('chatInput'),
    addError: (message) => state.errors.push(message),
    escapeHtml: (value) => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;'),
    uiIcon: () => '',
    currentSessionId: 'fixture',
    isProcessing: false,
    renderEditStrip: () => {},
    imageCompressionEnabled: options.enabled,
  });
  const readAsDataURL = window.FileReader.prototype.readAsDataURL;
  window.FileReader.prototype.readAsDataURL = function (blob) {
    state.reads.push(blob);
    return readAsDataURL.call(this, blob);
  };
  window.Image = class {
    constructor() {
      this.width = this.naturalWidth = width;
      this.height = this.naturalHeight = height;
    }
    set src(value) {
      this._src = value;
      queueMicrotask(() => options.decodeError ? this.onerror?.() : this.onload?.());
    }
    get src() { return this._src; }
    async decode() {}
  };
  window.createImageBitmap = async (image) => image;
  window.HTMLCanvasElement.prototype.getContext = function () {
    return {
      drawImage() {}, setTransform() {}, clearRect() {}, save() {}, restore() {},
      beginPath() {}, rect() {}, fill() {}, setLineDash() {}, strokeRect() {},
      scale() {}, translate() {},
    };
  };
  window.HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    const size = options.encodedSizes?.[state.encodings.length] ?? options.compressedSize ?? 64;
    state.encodings.push({ type, quality, width: this.width, height: this.height });
    const blob = new window.Blob([new Uint8Array(size).fill(7)], { type });
    const finish = () => callback(blob);
    if (options.deferFirstEncoding && state.encodings.length === 1) state.pendingEncodings.push(finish);
    else finish();
  };

  if (!options.noService) {
    vm.runInContext(compression, context, { filename: 'ImageCompression.js' });
    const optimize = window.IexaImageCompression.optimize;
    window.IexaImageCompression.optimize = (attachment) => {
      state.calls.push({ ...attachment });
      return optimize(attachment);
    };
  }
  vm.runInContext(section('const MAX_ATTACHMENTS = 8;', '// Send Message'), context, { filename: 'app.js:attachments' });
  vm.runInContext(section('function cloneAttachments(list)', 'function followUpStatusText()'), context);
  vm.runInContext(section('async function startEditingMessage(messageEl)', 'async function applyPendingEdit()'), context);
  vm.runInContext(section('async function uploadLargeAttachment(', 'function requireSessionModel()'), context);
  const addFiles = window.addFiles;
  window.addFiles = (files) => {
    const pending = addFiles(files);
    state.ingestions.push(pending);
    return pending;
  };
  return {
    window, state, context,
    attachments: () => vm.runInContext('pendingAttachments', context),
    file: (name, type, size = 256) => new window.File([new Uint8Array(size).fill(65)], name, { type, lastModified: 12345 }),
    readBlob: (blob, format = 'DataURL') => new Promise((resolve, reject) => {
      const reader = new window.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader['readAs' + format](blob);
    }),
  };
}

function assertCompressed(h, name, type, size = 64) {
  const attachment = h.attachments().at(-1);
  assert.equal(attachment.name, name);
  assert.equal(attachment.kind, 'image');
  assert.equal(attachment.type, type);
  assert.equal(attachment.mime, type);
  assert.equal(attachment.size, size);
  assert.match(attachment.dataUrl, new RegExp('^data:' + type + ';base64,'));
  assert.equal(h.state.calls.length, 1);
  assert.deepEqual(h.state.encodings.map(({ width, height }) => [width, height]), [[640, 360]]);
  assert.deepEqual(h.state.errors, []);
  return attachment;
}

test('file picker optimizes once, retaining JPEG type, dimensions and original input', async (t) => {
  const h = harness(t);
  const file = h.file('upload.jpg', 'image/jpeg');
  const input = h.window.document.getElementById('attachInput');
  Object.defineProperty(input, 'files', { value: [file] });
  input.dispatchEvent(new h.window.Event('change'));
  await h.state.ingestions.at(-1);

  assertCompressed(h, file.name, file.type);
  assert.equal(input.value, '');
  assert.equal(file.size, 256);
  assert.equal(h.state.calls[0].size, 256);
  assert.equal(Buffer.from(h.state.calls[0].dataUrl.split(',')[1], 'base64').length, 256);
});

test('clipboard paste optimizes once and leaves text-only paste unchanged', async (t) => {
  const h = harness(t);
  const file = h.file('clipboard.webp', 'image/webp');
  const paste = new h.window.Event('paste', { cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { items: [
    { kind: 'string' }, { kind: 'file', getAsFile: () => file },
  ] } });
  h.window.chatInput.dispatchEvent(paste);
  await h.state.ingestions.at(-1);
  assert.equal(paste.defaultPrevented, true);
  assertCompressed(h, file.name, file.type);

  const textPaste = new h.window.Event('paste', { cancelable: true });
  Object.defineProperty(textPaste, 'clipboardData', { value: { items: [{ kind: 'string' }] } });
  h.window.chatInput.dispatchEvent(textPaste);
  assert.equal(textPaste.defaultPrevented, false);
  assert.equal(h.state.calls.length, 1);
});

test('screenshot completion uses shared ingestion once even when Enter is pressed twice', async (t) => {
  const h = harness(t, { encodedSizes: [300, 64], deferFirstEncoding: true });
  h.window.iexaDesktop = { captureImage: async () => 'data:image/png;base64,QQ==' };
  vm.runInContext(screenshot, h.context, { filename: 'ScreenshotCapture.js' });
  await h.window.IexaScreenshot.start();
  const canvas = h.window.document.querySelector('.shot-canvas');
  assert.ok(canvas);
  canvas.dispatchEvent(new h.window.MouseEvent('pointerdown', { button: 0, clientX: 0, clientY: 0 }));
  canvas.dispatchEvent(new h.window.MouseEvent('pointermove', { clientX: 640, clientY: 360 }));
  canvas.dispatchEvent(new h.window.MouseEvent('pointerup'));
  for (let i = 0; i < 2; i++) h.window.document.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(h.state.pendingEncodings.length, 1, 'only one screenshot is committed');
  h.state.pendingEncodings.shift()();
  await h.state.ingestions.at(-1);

  const attachment = h.attachments()[0];
  assert.equal(h.attachments().length, 1);
  assert.match(attachment.name, /\.png$/);
  assert.equal(attachment.mime, 'image/png');
  assert.equal(attachment.type, 'image/png');
  assert.equal(attachment.size, 64);
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.state.ingestions.length, 1);
  assert.deepEqual(h.state.encodings.map(({ width, height }) => [width, height]), [[640, 360], [640, 360]]);
  assert.equal(h.window.document.querySelector('.shot-overlay'), null);
  assert.deepEqual(h.state.errors, []);
});

test('dragged images infer missing MIME and enter the same single optimization path', async (t) => {
  const h = harness(t);
  const file = h.file('dropped.png', '');
  const drop = new h.window.Event('drop', { cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
  h.window.document.querySelector('.chat-input-area').dispatchEvent(drop);
  await h.state.ingestions.at(-1);
  assertCompressed(h, file.name, 'image/png');
});

test('disabled compression, decode failures and larger encodings retain original bytes', async (t) => {
  for (const options of [{ enabled: false }, { decodeError: true }, { compressedSize: 300 }, { noService: true }]) {
    const h = harness(t, options);
    const file = h.file('unchanged.png', 'image/png');
    const original = await h.readBlob(file);
    await h.window.addFiles([file]);
    const attachment = h.attachments()[0];
    assert.equal(attachment.dataUrl, original);
    assert.equal(attachment.size, file.size);
    assert.equal(attachment.type, file.type);
    assert.equal(h.state.calls.length, options.noService ? 0 : 1);
    if (options.enabled === false || options.noService) assert.equal(h.state.encodings.length, 0);
    assert.deepEqual(h.state.errors, []);
  }
});

test('non-image attachments and unsupported GIF retain their existing formats and large file handles', async (t) => {
  const h = harness(t);
  const text = new h.window.File(['existing text'], 'notes.txt', { type: 'text/plain' });
  const binary = h.file('archive.zip', 'application/zip');
  const gif = h.file('animated.gif', 'image/gif');
  const large = h.file('large.zip', 'application/zip', 8 * MIB + 1);
  await h.window.addFiles([text, binary, gif, large]);
  const attachments = h.attachments();
  assert.equal(attachments[0].text, 'existing text');
  assert.equal(attachments[0].kind, 'text');
  assert.equal(attachments[1].dataUrl, await h.readBlob(binary));
  assert.equal(attachments[1].kind, 'file');
  assert.equal(attachments[2].dataUrl, await h.readBlob(gif));
  assert.equal(attachments[2].size, gif.size);
  assert.equal(attachments[3].file, large);
  assert.equal(attachments[3].large, true);
  assert.equal(attachments[3].dataUrl, undefined);
  assert.equal(h.state.calls.length, 1, 'only the GIF is passed to the image helper');
  assert.equal(h.state.encodings.length, 0);
  assert.equal(h.state.reads.includes(large), false);
  assert.deepEqual(h.state.errors, []);
});

test('large images compressed below the inline limit are sent inline once', async (t) => {
  const h = harness(t);
  const file = h.file('large.jpg', 'image/jpeg', 8 * MIB + 1);
  await h.window.addFiles([file]);
  const attachment = assertCompressed(h, file.name, file.type);
  const prepared = await h.window.prepareAttachmentsForChat([attachment], 'fixture');
  assert.equal(prepared[0], attachment);
  assert.equal(attachment.file, undefined);
  assert.equal(attachment.large, undefined);
  assert.equal(h.state.calls.length, 1);
});

test('large images still above the limit upload their optimized bytes with matching metadata', async (t) => {
  const compressedSize = 8 * MIB + 1;
  const h = harness(t, { compressedSize });
  const original = h.file('large.png', 'image/png', 9 * MIB);
  await h.window.addFiles([original]);
  const attachment = h.attachments()[0];
  assert.notStrictEqual(attachment.file, original);
  assert.equal(attachment.size, compressedSize);
  assert.equal(attachment.file.size, compressedSize);
  assert.equal(attachment.file.type, original.type);
  assert.equal(attachment.file.name, original.name);
  assert.equal(attachment.file.lastModified, original.lastModified);
  assert.equal(attachment.dataUrl, undefined);
  assert.equal(attachment.large, true);
  assert.equal(new Uint8Array(await h.readBlob(attachment.file, 'ArrayBuffer'))[0], 7);

  const requests = [];
  const uploaded = [];
  let received = 0;
  h.window.API_BASE = '';
  h.window.fetch = async (url, init) => {
    requests.push({ url, init });
    let result;
    if (url.endsWith('/init')) result = { uploadId: 'fixture-upload', chunkBytes: 4 * MIB };
    else if (url.includes('/chunk?')) {
      uploaded.push(Buffer.from(await h.readBlob(init.body, 'ArrayBuffer')));
      received += init.body.size;
      result = { received };
    } else result = { savedPath: 'uploads/fixture/large.png' };
    return { ok: true, json: async () => result };
  };
  const prepared = await h.window.prepareAttachmentsForChat([attachment], 'fixture');
  assert.equal(prepared[0].savedPath, 'uploads/fixture/large.png');
  assert.equal(prepared[0].size, compressedSize);
  assert.equal(prepared[0].mime, original.type);
  assert.equal(JSON.parse(requests[0].init.body).size, compressedSize);
  assert.deepEqual(Buffer.concat(uploaded), Buffer.alloc(compressedSize, 7));
  assert.equal(h.state.calls.length, 1, 'sending does not recompress the attachment');
  assert.equal(original.size, 9 * MIB);
  assert.deepEqual(h.state.errors, []);
});

test('disabled compression preserves a large image file for the existing chunk path', async (t) => {
  const h = harness(t, { enabled: false });
  const original = h.file('large.webp', 'image/webp', 8 * MIB + 1);
  await h.window.addFiles([original]);
  const attachment = h.attachments()[0];
  assert.equal(attachment.file, original);
  assert.equal(attachment.size, original.size);
  assert.equal(attachment.mime, original.type);
  assert.equal(attachment.large, true);
  assert.equal(attachment.dataUrl, undefined);
  assert.equal(h.state.calls.length, 1);
  assert.equal(h.state.encodings.length, 0);
});

test('queue/send preparation and restoring message history do not recompress or mutate stored images', async (t) => {
  const h = harness(t);
  await h.window.addFiles([h.file('new.png', 'image/png')]);
  const original = h.state.calls[0];
  const originalSnapshot = { ...original };
  const cloned = h.window.cloneAttachments(h.attachments());
  assert.notStrictEqual(cloned[0], h.attachments()[0]);
  await h.window.prepareAttachmentsForChat(cloned, 'fixture');
  await h.window.prepareAttachmentsForChat(cloned, 'fixture');
  assert.equal(h.state.calls.length, 1);
  assert.deepEqual(original, originalSnapshot);

  const storedAttachment = Object.freeze({
    name: 'historical.png', kind: 'image', mime: 'image/png', size: 512,
    previewUrl: 'data:image/png;base64,aGlzdG9yeQ==', savedPath: 'uploads/fixture/historical.png',
  });
  const source = Object.freeze({ content: 'original prompt', attachments: Object.freeze([storedAttachment]) });
  const storedBefore = JSON.stringify(source);
  const message = h.window.document.createElement('div');
  message._userSource = source;
  await h.window.startEditingMessage(message);
  const restored = h.attachments()[0];
  assert.notStrictEqual(restored, storedAttachment);
  assert.equal(restored.dataUrl, storedAttachment.previewUrl);
  assert.equal(restored.savedPath, storedAttachment.savedPath);
  assert.equal(restored.size, storedAttachment.size);
  assert.equal(h.window.chatInput.value, source.content);
  assert.equal(h.state.calls.length, 1);
  assert.equal(JSON.stringify(source), storedBefore);
});

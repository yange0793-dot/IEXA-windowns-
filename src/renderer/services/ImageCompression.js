// Optional, same-resolution image compression for renderer attachments.
//
// This is deliberately a classic standalone script. The chat pipeline can
// call window.IexaImageCompression.optimize without importing a module, and a
// browser that cannot decode or encode the image simply receives the original
// attachment back.
(function (root) {
  'use strict';

  const SUPPORTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
  const LOSSY_QUALITY = 0.82;

  function normalizeMime(value) {
    return String(value || '').split(';', 1)[0].trim().toLowerCase();
  }

  function parseDataUrl(value) {
    const match = /^data:([^,]*),([\s\S]*)$/i.exec(String(value || ''));
    if (!match) return { mime: '', byteLength: null };

    const header = match[1] || '';
    const mime = normalizeMime(header.split(';', 1)[0]);
    if (!/;\s*base64(?:;|$)/i.test(header)) {
      // The supported upload formats normally arrive as base64 data URLs. Do
      // not guess the byte count for a percent-encoded payload: without an
      // authoritative size it is safer to retain the original.
      return { mime, byteLength: null };
    }

    const payload = match[2].replace(/\s/g, '');
    if (!payload || !/^[a-z0-9+/]*={0,2}$/i.test(payload)) {
      return { mime, byteLength: null };
    }
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    return {
      mime,
      byteLength: Math.max(0, Math.floor(payload.length * 3 / 4) - padding),
    };
  }

  function declaredSize(attachment) {
    const size = Number(attachment && attachment.size);
    return Number.isFinite(size) && size > 0 ? size : null;
  }

  function candidateIsSmaller(candidateSize, dataUrlSize, attachmentSize) {
    const limits = [dataUrlSize, attachmentSize].filter((size) => Number.isFinite(size) && size > 0);
    return limits.length > 0 && limits.every((size) => candidateSize < size);
  }

  function decodeImage(dataUrl) {
    return new Promise((resolve, reject) => {
      let image;
      try {
        if (typeof root.Image === 'function') image = new root.Image();
        else if (root.document && typeof root.document.createElement === 'function') image = root.document.createElement('img');
        else throw new Error('Image decoder unavailable');
      } catch (error) {
        reject(error);
        return;
      }

      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };
      image.onload = () => finish(resolve, image);
      image.onerror = () => finish(reject, new Error('Image decode failed'));
      try {
        image.decoding = 'async';
        image.src = dataUrl;
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  function imageDimensions(image) {
    const width = Number(image && (image.naturalWidth || image.width));
    const height = Number(image && (image.naturalHeight || image.height));
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  }

  function createCanvas(width, height) {
    let canvas = null;
    if (typeof root.OffscreenCanvas === 'function') {
      try {
        canvas = new root.OffscreenCanvas(width, height);
      } catch {
        canvas = null;
      }
    }
    if (!canvas && root.document && typeof root.document.createElement === 'function') {
      canvas = root.document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
    }
    if (!canvas) return null;
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function encodeCanvas(canvas, mime) {
    const quality = mime === 'image/png' ? undefined : LOSSY_QUALITY;

    if (typeof canvas.convertToBlob === 'function') {
      const options = { type: mime };
      if (quality !== undefined) options.quality = quality;
      return Promise.resolve().then(() => canvas.convertToBlob(options));
    }

    if (typeof canvas.toBlob !== 'function') return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (blob) => {
        if (settled) return;
        settled = true;
        resolve(blob || null);
      };
      try {
        const returned = canvas.toBlob(finish, mime, quality);
        // The browser API is callback-based, but accepting a synchronous or
        // promise-returning native shim makes the helper usable in embedded
        // renderers and test harnesses too.
        if (returned && typeof returned.then === 'function') returned.then(finish, () => finish(null));
        else if (returned && typeof returned.size === 'number') finish(returned);
      } catch {
        finish(null);
      }
    });
  }

  function blobToDataUrl(blob, mime) {
    if (!blob) return Promise.resolve(null);

    if (typeof root.FileReader === 'function') {
      return new Promise((resolve) => {
        const reader = new root.FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        try {
          reader.readAsDataURL(blob);
        } catch {
          resolve(null);
        }
      });
    }

    if (typeof blob.arrayBuffer !== 'function') return Promise.resolve(null);
    return blob.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunkSize = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
      }
      const encoder = typeof root.btoa === 'function'
        ? root.btoa.bind(root)
        : typeof btoa === 'function' ? btoa : null;
      return encoder ? `data:${mime};base64,${encoder(binary)}` : null;
    }).catch(() => null);
  }

  function compressionEnabled() {
    return !(typeof globalThis !== 'undefined' && globalThis.imageCompressionEnabled === false);
  }

  async function optimize(attachment) {
    if (!attachment || typeof attachment !== 'object' || !compressionEnabled()) return attachment;

    const dataUrl = typeof attachment.dataUrl === 'string' ? attachment.dataUrl : '';
    if (!dataUrl) return attachment;

    const dataInfo = parseDataUrl(dataUrl);
    const sourceMime = [attachment.type, attachment.mime, dataInfo.mime]
      .map(normalizeMime)
      .find((mime) => SUPPORTED_TYPES.has(mime));
    if (!sourceMime) return attachment;

    const attachmentSize = declaredSize(attachment);
    if (!Number.isFinite(dataInfo.byteLength) && !attachmentSize) return attachment;

    try {
      const image = await decodeImage(dataUrl);
      const dimensions = imageDimensions(image);
      if (!dimensions) return attachment;

      const canvas = createCanvas(dimensions.width, dimensions.height);
      if (!canvas || typeof canvas.getContext !== 'function') return attachment;
      // A fresh alpha-capable canvas keeps transparent PNG/WebP pixels
      // transparent. No background fill and no alternate dimensions are used.
      const context = canvas.getContext('2d', { alpha: true });
      if (!context || typeof context.drawImage !== 'function') return attachment;
      context.drawImage(image, 0, 0, dimensions.width, dimensions.height);

      const blob = await encodeCanvas(canvas, sourceMime);
      const blobType = normalizeMime(blob && blob.type);
      const compressedSize = Number(blob && blob.size);
      if (!blob || !Number.isFinite(compressedSize) || compressedSize <= 0) return attachment;
      // Unsupported WebP encoders often silently return PNG. Do not change
      // the attachment type behind the caller's back.
      if (blobType && blobType !== sourceMime) return attachment;
      if (!candidateIsSmaller(compressedSize, dataInfo.byteLength, attachmentSize)) return attachment;

      const compressedDataUrl = await blobToDataUrl(blob, sourceMime);
      if (!compressedDataUrl) return attachment;
      const compressedInfo = parseDataUrl(compressedDataUrl);
      if (compressedInfo.mime && compressedInfo.mime !== sourceMime) return attachment;

      return { ...attachment, dataUrl: compressedDataUrl, size: compressedSize };
    } catch {
      // Decoding and encoding are optional enhancements. A failed native
      // operation must never remove an image from the outbound attachment set.
      return attachment;
    }
  }

  root.IexaImageCompression = { optimize };
}(typeof window !== 'undefined' ? window : globalThis));

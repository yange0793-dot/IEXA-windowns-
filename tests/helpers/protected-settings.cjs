'use strict';
// Real vault serialization with a disposable, in-memory test codec. This is
// injected only into the test process; production never gets a plaintext or
// environment-controlled SecretStore fallback. Refuse all paths outside the
// disposable fixture, including accidental references to user settings.
const path = require('node:path');
const fs = require('node:fs');
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');

module.exports = function installFixtureSecretStore(root) {
  root = fs.realpathSync.native(root);
  const secrets = require('../../dist/main/security/SecretStore');
  const key = randomBytes(32);
  const store = secrets.createProtectedSettingsStore({
    id: 'fixture-aes-256-gcm-v1',
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]);
    },
    decrypt(value) {
      const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
    },
  });
  const originals = { loadProtectedSettings: secrets.loadProtectedSettings, saveProtectedSettings: secrets.saveProtectedSettings };
  for (const name of Object.keys(originals)) {
    secrets[name] = (file, ...args) => {
      const relative = path.relative(path.resolve(root), path.resolve(file));
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Test vault path is outside the fixture');
      return store[name](file, ...args);
    };
  }
  return () => { Object.assign(secrets, originals); key.fill(0); };
};

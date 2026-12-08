'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
if (process.platform !== 'darwin') throw Error('Build the macOS bridge on macOS.');
const root = path.resolve(__dirname, '..');
for (const [file, name, frameworks] of [
  ['main.swift', 'IexaDesktopAgent', ['AppKit', 'ApplicationServices', 'Vision']],
  ['speech.swift', 'IexaSpeechInput', ['Speech', 'AVFoundation']],
]) {
  const source = path.join(root, 'desktop-agent/macos', file);
  const destination = path.join(root, 'desktop-agent/macos/publish', name);
  if (fs.existsSync(destination) && fs.statSync(destination).mtimeMs >= fs.statSync(source).mtimeMs) {
    console.log(`Reusing the current ${name}.`);
    continue;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const result = spawnSync('/usr/bin/swiftc', ['-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.0`,
    ...frameworks.flatMap(name => ['-framework', name]), source, '-o', destination], { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || Error(`${name} compilation failed.`);
  console.log(`Compiled ${destination}`);
}

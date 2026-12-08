'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
if (process.platform !== 'darwin') throw Error('Build the macOS bridge on macOS.');
const root = path.resolve(__dirname, '..');
const source = path.join(root, 'desktop-agent/macos/main.swift');
const destination = path.join(root, 'desktop-agent/macos/publish/IexaDesktopAgent');
if (fs.existsSync(destination) && fs.statSync(destination).mtimeMs >= fs.statSync(source).mtimeMs) {
  console.log('Reusing the current macOS desktop bridge.');
  process.exit(0);
}
fs.mkdirSync(path.dirname(destination), { recursive: true });
const result = spawnSync('/usr/bin/swiftc', ['-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx13.0`,
  '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'Vision', source, '-o', destination], { stdio: 'inherit' });
if (result.error || result.status !== 0) throw result.error || Error('macOS desktop bridge compilation failed.');
console.log(`Compiled only the platform-specific macOS bridge: ${destination}`);

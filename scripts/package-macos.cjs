'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { copyProductionDependencies } = require('./package-production.cjs');
const { runtimeDir } = require('./electron-config.cjs');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const app = path.join(root, 'release/IEXA.app');
const contents = path.join(app, 'Contents');
const bundled = path.join(contents, 'Resources/app');
if (process.platform !== 'darwin') throw Error('macOS is required.');
if (fs.existsSync(app)) throw Error(`Package output already exists: ${app}. Move or remove that previous task build explicitly.`);
fs.mkdirSync(path.dirname(app), { recursive: true });
fs.cpSync(path.join(runtimeDir(), 'Electron.app'), app, { recursive: true, verbatimSymlinks: true });
fs.mkdirSync(bundled, { recursive: true });
for (const relative of ['dist', 'src/renderer', 'resources', 'electron-entry.js', 'preload.js', 'LICENSE']) {
  fs.cpSync(path.join(root, relative), path.join(bundled, relative), { recursive: true });
}
fs.cpSync(path.join(root, 'desktop-agent/macos/publish'), path.join(bundled, 'desktop-agent/macos/publish'), { recursive: true });
fs.writeFileSync(path.join(bundled, 'package.json'), JSON.stringify({
  name: pkg.name, version: pkg.version, description: pkg.description, main: pkg.main, dependencies: pkg.dependencies,
}, null, 2) + '\n');
const count = copyProductionDependencies(root, bundled);
fs.renameSync(path.join(contents, 'MacOS/Electron'), path.join(contents, 'MacOS/IEXA'));
function run(file, args) {
  const result = spawnSync(file, args, { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || Error(`${file} failed.`);
}
const plist = path.join(contents, 'Info.plist');
for (const [key, value] of Object.entries({
  CFBundleExecutable: 'IEXA', CFBundleName: 'IEXA', CFBundleDisplayName: 'IEXA',
  CFBundleIdentifier: 'app.IEXA.desktop', CFBundleShortVersionString: pkg.version, CFBundleVersion: pkg.version,
  NSMicrophoneUsageDescription: 'IEXA uses the microphone when you choose voice input.',
  NSSpeechRecognitionUsageDescription: 'IEXA transcribes speech when you choose voice input.',
  NSScreenCaptureUsageDescription: 'IEXA captures the selected screen or window for desktop tasks.',
  NSAppleEventsUsageDescription: 'IEXA operates applications for desktop tasks you request.',
})) {
  const exists = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plist], { stdio: 'ignore' }).status === 0;
  run('/usr/libexec/PlistBuddy', ['-c', `${exists ? 'Set' : 'Add'} :${key}${exists ? '' : ' string'} ${value}`, plist]);
}
// Use the project's original artwork; icon conversion does not compile code.
const iconset = path.join(root, 'release/iexa.iconset');
fs.mkdirSync(iconset, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const target = path.join(iconset, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
    run('/usr/bin/sips', ['-z', String(size * scale), String(size * scale), path.join(root, 'resources/icon.png'), '--out', target]);
  }
}
run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', path.join(contents, 'Resources/electron.icns')]);
fs.rmSync(iconset, { recursive: true });
// Ad-hoc signatures otherwise use a changing cdhash as the designated identity,
// invalidating the user's privacy grants after every local rebuild.
run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--identifier', 'app.IEXA.desktop',
  '--requirements', '=designated => identifier "app.IEXA.desktop"', app]);
run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
console.log(`Packaged ${app} with ${count} existing production packages and the official prebuilt Electron runtime.`);

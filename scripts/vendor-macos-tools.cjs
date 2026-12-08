'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const version = '0.14.4';
const destination = path.join(root, 'resources/formatters/ruff');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function main() {
  if (process.platform !== 'darwin') throw Error('macOS is required.');
  const present = fs.existsSync(destination) && spawnSync(destination, ['--version'], { encoding: 'utf8' });
  if (!present || present.status !== 0 || present.stdout.trim() !== `ruff ${version}`) {
    const metadataURL = `https://pypi.org/pypi/ruff/${version}/json`;
    const metadata = await fetch(metadataURL, { signal: AbortSignal.timeout(30000) });
    if (!metadata.ok) throw Error(`Ruff metadata HTTP ${metadata.status}`);
    const data = await metadata.json();
    const suffix = process.arch === 'arm64' ? '_arm64.whl' : '_x86_64.whl';
    const wheel = data.urls.find(file => file.filename.includes('macosx_') && file.filename.endsWith(suffix));
    if (!wheel) throw Error('No official Ruff wheel for this Mac.');
    const response = await fetch(wheel.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw Error(`Ruff wheel HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== wheel.digests.sha256) throw Error('Ruff official wheel checksum mismatch.');
    const unpack = spawnSync('python3', ['-I', '-c',
      'import io,sys,zipfile; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); names=[n for n in z.namelist() if n.endswith("/ruff") and not n.endswith("/")]; assert len(names)==1, names; sys.stdout.buffer.write(z.read(names[0]))'],
    { input: bytes, maxBuffer: 100 * 1024 * 1024 });
    if (unpack.error || unpack.status !== 0) throw unpack.error || Error(unpack.stderr.toString());
    fs.writeFileSync(destination, unpack.stdout, { mode: 0o755 });
    const manifest = { name: 'Ruff', version, platform: `${process.platform}-${process.arch}`, metadataURL,
      wheel: { filename: wheel.filename, url: wheel.url, sha256: wheel.digests.sha256 },
      executable: { path: 'ruff', sha256: hash(unpack.stdout) }, license: { name: 'MIT', path: 'ruff-LICENSE.txt' } };
    fs.writeFileSync(path.join(root, 'resources/formatters/macos-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  }
  const result = spawnSync(destination, ['--version'], { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || Error('Ruff failed on this Mac.');
  const pyright = path.join(root, 'resources/language-services/pyright/dist/server.js');
  if (!fs.existsSync(pyright)) {
    const restored = spawnSync(process.execPath, [path.join(root, 'scripts/vendor-python-language.cjs')], { stdio: 'inherit' });
    if (restored.error || restored.status !== 0) throw restored.error || Error('Pyright restoration failed.');
  }
  console.log('Reused official prebuilt Ruff and portable Pyright; neither was compiled.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });

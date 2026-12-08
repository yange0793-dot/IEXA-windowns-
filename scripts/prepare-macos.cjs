'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
if (process.platform !== 'darwin') throw Error('macOS is required.');
function run(file, args) {
  const result = spawnSync(file, args, { cwd: root, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || Error(`${file} failed.`);
}
run(process.execPath, ['download_electron.js', '--install']);
run(process.execPath, ['scripts/rebuild-native.cjs']);
run(process.execPath, ['scripts/vendor-macos-tools.cjs']);
run(process.execPath, ['scripts/build-macos-desktop.cjs']);
run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit']);
// Keep the upstream dist for portable modules; emit only platform adaptations.
const adapted = ['main/tools/DesktopAgent.ts', 'main/tools/desktop/MacDesktopAdapter.ts',
  'main/tools/desktop/DesktopControlSession.ts', 'main/tools/desktop/DesktopLiveState.ts',
  'main/ide/ProjectRunPlanner.ts', 'main/server.ts', 'main/IexaNoticeHost.ts', 'main/agent/SystemPrompt.ts',
  'main/tools/SearchTools.ts', 'main/tools/ToolExecutors.ts', 'main/security/NetworkPolicy.ts', 'main/api/TtsRoutes.ts'];
for (const relative of adapted) {
  const source = path.join(root, 'src', relative);
  const output = path.join(root, 'dist', relative.replace(/\.ts$/, '.js'));
  const result = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    fileName: source,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true, sourceMap: true },
  });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, result.outputText);
  if (result.sourceMapText) fs.writeFileSync(output + '.map', result.sourceMapText);
}
console.log(`Reused the upstream dist; compiled ${adapted.length} adapted TypeScript modules only.`);

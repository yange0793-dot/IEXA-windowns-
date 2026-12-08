'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
if (process.platform !== 'darwin') throw Error('macOS is required.');
const workspace = process.argv[2] || path.join(os.homedir(), 'Library/Application Support/IEXA-WIN/workspace');
const environment = path.join(workspace, 'integrations/speech');
const python = path.join(environment, 'bin/python');
function run(executable, args) {
  const result = spawnSync(executable, args, { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw result.error || Error(`${executable} failed.`);
}
if (!fs.existsSync(python)) run('python3', ['-m', 'venv', environment]);
run(python, ['-m', 'pip', 'install', 'edge-tts==7.4.2']);
console.log(`Installed the read-aloud runtime in ${environment}.`);

'use strict';
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function installMacSpeech({ ipcMain, app, root }) {
  let active;
  function stop(abort = false) {
    if (!active) return;
    const child = active;
    child.stdin.write(abort ? 'abort\n' : 'stop\n');
    const timer = setTimeout(() => { if (!child.killed) child.kill(); }, 3000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }
  ipcMain.handle('iexa:speech-start', (event, locale) => {
    if (active) throw Error('Speech input is already active.');
    const language = typeof locale === 'string' && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale) ? locale : 'zh-CN';
    const child = spawn(path.join(root, 'desktop-agent/macos/publish/IexaSpeechInput'), ['--locale', language], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    active = child;
    let ended = false;
    const send = payload => {
      if (!event.sender.isDestroyed()) event.sender.send('iexa:speech-event', payload);
    };
    const end = () => {
      if (active === child) active = undefined;
      if (!ended) { ended = true; send({ type: 'end' }); }
      event.sender.removeListener('did-start-navigation', navigate);
      event.sender.removeListener('destroyed', abort);
    };
    const abort = () => { if (active === child) stop(true); };
    const navigate = (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) abort(); };
    event.sender.on('did-start-navigation', navigate);
    event.sender.once('destroyed', abort);
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const payload = JSON.parse(line);
        if (payload.type === 'end') ended = true;
        send(payload);
      } catch { send({ type: 'error', error: 'Invalid native speech response.' }); stop(true); }
    });
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-1000); });
    child.stdin.on('error', () => {});
    child.once('error', error => { send({ type: 'error', error: error.message }); end(); });
    child.once('exit', code => {
      if (!ended && code) send({ type: 'error', error: diagnostic || `Native speech exited (${code}).` });
      end();
    });
    return { started: true };
  });
  ipcMain.handle('iexa:speech-stop', (_event, abort) => { stop(abort === true); return { stopped: true }; });
  app.on('before-quit', () => stop(true));
}
module.exports = { installMacSpeech };

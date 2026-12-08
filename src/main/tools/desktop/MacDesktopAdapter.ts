import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ToolExecutionResult } from '../../providers/types';
import { desktopApplicationRoot } from './DesktopHelperPath';
import { assertDesktopHelpersOpen, trackDesktopHelper } from './DesktopHelperLifetime';
import { recordDesktopTransportPreview } from './DesktopLiveState';

/** The native bridge shares the managed observation/ownership protocol. */
export class MacDesktopAdapter {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private nonce = '';
  constructor(private readonly captureFrames: boolean) {}

  close(): void {
    const child = this.child;
    this.child = undefined;
    child?.stdin.end();
    child?.kill();
    for (const request of this.pending.values()) request.reject(new Error('macOS desktop bridge stopped; observe before further input.'));
    this.pending.clear();
  }

  private start(): ChildProcessWithoutNullStreams {
    assertDesktopHelpersOpen();
    if (this.child) return this.child;
    const executable = path.join(desktopApplicationRoot().replace(/\.asar$/i, '.asar.unpacked'), 'desktop-agent/macos/publish/IexaDesktopAgent');
    if (!fs.existsSync(executable)) throw new Error('macOS desktop bridge missing. Run npm run desktop:mac.');
    const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    trackDesktopHelper(child);
    this.child = child;
    this.nonce = randomUUID();
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2000); });
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const reply = JSON.parse(line);
        const request = this.pending.get(reply.id);
        if (request) { this.pending.delete(reply.id); request.resolve(reply); }
      } catch { this.close(); }
    });
    child.once('error', () => this.close());
    child.once('exit', () => {
      if (this.child === child) {
        for (const request of this.pending.values()) request.reject(new Error(`macOS desktop bridge exited. ${diagnostic}`));
        this.pending.clear();
        this.child = undefined;
      }
    });
    return child;
  }

  async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const abort = () => this.close();
    try {
      signal?.throwIfAborted();
      const child = this.start(), id = randomUUID();
      const reply = new Promise<any>((resolve, reject) => this.pending.set(id, { resolve, reject }));
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(abort, Math.max(15000, Math.min(90000, Number(args.timeoutMs || args.waitForWindowMs || 15000) + 5000)));
      child.stdin.write(JSON.stringify({ ...args, id }) + '\n');
      const response = await reply;
      const bytes = typeof response.imageBase64 === 'string' ? Buffer.from(response.imageBase64, 'base64') : undefined;
      delete response.imageBase64;
      delete response.id;
      const result: ToolExecutionResult = {
        success: response.ok === true && response.data?.found !== false,
        output: JSON.stringify(response), durationMs: Date.now() - started,
        metadata: { action: args.action, nativeInstanceNonce: this.nonce, backgroundAdapter: 'macos-accessibility', backgroundCapabilities: ['AXPress', 'AXValue'] },
      };
      if (bytes?.length) {
        const preview = { ...result, imageData: bytes, imageMimeType: 'image/png' };
        recordDesktopTransportPreview(preview, { backend: 'native' });
        if (args.action === 'frame' || args.captureFrame === true || args.captureFrame !== false && this.captureFrames) {
          result.imageData = bytes; result.imageMimeType = 'image/png';
        }
      }
      return result;
    } catch (error) {
      return { success: false, output: (error as Error).message, cancelled: signal?.aborted || undefined, durationMs: Date.now() - started };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}

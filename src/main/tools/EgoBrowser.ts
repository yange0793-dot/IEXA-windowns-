import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ToolExecutionResult } from '../providers/types';

const queues = new Map<string, Promise<void>>();
const readActions = new Set(['pages', 'snapshot', 'screenshot']);
export const egoBrowserReadOnly = (action: unknown): boolean => readActions.has(String(action));

export function egoWebUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) throw new Error('Invalid browser URL.');
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP/HTTPS URLs without credentials are supported.');
  return url.href;
}

function egoExecutable(): string {
  if (process.env.IEXA_EGO_BROWSER_PATH) return process.env.IEXA_EGO_BROWSER_PATH;
  const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser');
  return fs.existsSync(local) ? local : 'ego-browser';
}

/** The installed CLI owns authentication and transport; no guessed CDP port. */
export class EgoBrowser {
  constructor(private readonly workspace: string, private readonly executable: string = egoExecutable()) {}

  async execute(args: Record<string, unknown>, signal?: AbortSignal, owner = 'external-links'): Promise<ToolExecutionResult> {
    const name = 'iExA ' + createHash('sha256').update(path.resolve(this.workspace) + '\0' + owner).digest('hex').slice(0, 20);
    const previous = queues.get(name) || Promise.resolve();
    const execution = previous.then(() => this.run(name, args, signal));
    const tail = execution.then(() => undefined, () => undefined);
    queues.set(name, tail);
    try { return await execution; }
    finally { if (queues.get(name) === tail) queues.delete(name); }
  }

  private async run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const started = Date.now();
    try {
      if (signal?.aborted) throw new Error('Ego Lite operation cancelled before dispatch.');
      const action = String(args.action || 'snapshot');
      if (!['pages', 'navigate', 'snapshot', 'click', 'fill', 'press', 'select_option', 'evaluate', 'screenshot', 'close', 'finish'].includes(action)) throw new Error('Unknown Ego Lite browser action.');
      const input = { ...args, action, ...(action === 'navigate' ? { url: egoWebUrl(args.url) } : {}) };
      if (args.page !== undefined && (typeof args.page !== 'string' || !/^p\d+$/.test(args.page))) throw new Error('Use the page label returned by Ego Lite.');
      if (['click', 'fill', 'press', 'select_option'].includes(action) && (typeof args.selector !== 'string' || !args.selector)) throw new Error(action + ' requires selector from the current snapshot.');
      if (action === 'fill' && typeof args.text !== 'string') throw new Error('fill requires text.');
      if (action === 'press' && (typeof args.key !== 'string' || !args.key)) throw new Error('press requires key.');
      if (action === 'select_option' && typeof args.value !== 'string') throw new Error('select_option requires value.');
      if (action === 'evaluate' && (typeof args.expression !== 'string' || !args.expression)) throw new Error('evaluate requires expression.');
      if (action === 'close' && !args.page) throw new Error('close requires an explicit page label.');
      if (args.new_page === true && action !== 'navigate') throw new Error('new_page is only supported for navigate.');
      if (args.keep !== undefined && (!Array.isArray(args.keep) || args.keep.some(label => typeof label !== 'string' || !/^p\d+$/.test(label)))) throw new Error('keep must contain page labels.');
      const script = `
const input = ${JSON.stringify(input)};
const name = ${JSON.stringify(name)};
const entry = (await listTaskSpaces()).find(space => space.name === name);
if (input.read_only && (!entry || entry.ownership !== "agent")) throw new Error("No active Agent-owned Ego space; navigation or control acquisition is unavailable in plan mode.");
if (!entry && input.action === "finish") {
  console.log("IEXA_EGO_RESULT=" + JSON.stringify({ backend: "ego-lite", closed: true }));
} else {
  const task = !entry ? await taskSpace(name)
    : entry.ownership === "user" ? await claimTaskSpace(entry.id)
    : entry.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(entry.id)
    : await taskSpace(entry.id);
  let pages = await task.pages();
  if (entry?.ownership === "user" && !input.handoff) {
    for (const tab of await task.tabs()) if (!tab.label) await task.adopt(tab.page);
    pages = await task.pages();
  }
  const result = { backend: "ego-lite", taskSpaceId: task.spaceId };
  if (input.action === "finish") {
    await task.finish({ keep: input.keep || [] });
    result.closed = true;
  } else if (input.action === "pages") {
    result.pages = (await task.tabs()).map(tab => ({ page: tab.label, title: tab.title, url: tab.url, openedBy: tab.openedBy }));
  } else {
    let page;
    if (input.page) {
      if (!pages.some(page => page.label === input.page)) throw new Error("Page is no longer available; list pages again.");
      page = task.page(input.page);
    } else if (input.new_page && (pages.length !== 1 || !["about:blank", "chrome://newtab/", "chrome://new-tab-page/"].includes(await pages[0].url()))) {
      page = await task.newPage();
    } else {
      if (input.read_only && !pages.length) throw new Error("No managed page to observe in plan mode.");
      page = pages[0] || await task.newPage();
    }
    result.page = page.label;
    if (input.action === "navigate") {
      if (input.bootstrap) {
        await page.goto(input.bootstrap.origin);
        const login = await page.fetch("/api/auth/bootstrap", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: input.bootstrap.token }) });
        if (!login.ok) throw new Error("iExA preview login failed (" + login.status + ").");
      }
      await page.goto(input.url);
    }
    else if (input.action === "click") await page.click(input.selector);
    else if (input.action === "fill") await page.fill(input.selector, input.text);
    else if (input.action === "press") await page.press(input.selector, input.key);
    else if (input.action === "select_option") await page.selectOption(input.selector, input.value);
    else if (input.action === "evaluate") result.value = await page.evaluate(input.expression);
    else if (input.action === "screenshot") {
      const file = await page.screenshot();
      result.png = (await (await import("node:fs/promises")).readFile(file)).toString("base64");
    } else if (input.action === "close") {
      if (page.openedBy !== "agent") throw new Error("Only Agent-created pages can be closed.");
      await page.close();
      result.closed = true;
    }
    if (input.action !== "close") {
      result.url = await page.url();
      result.title = await page.title();
      if (!["evaluate", "screenshot"].includes(input.action) && !input.handoff) result.snapshot = await page.snapshot(input.full_page ? { scope: "full_page" } : {});
    }
    if (input.handoff) await task.finish({ keep: "all" });
  }
  console.log("IEXA_EGO_RESULT=" + JSON.stringify(result));
}`;
      const stdout = await new Promise<string>((resolve, reject) => {
        let closed = false;
        let complete: { error: Error | null; stdout: string; stderr: string } | undefined;
        const settle = () => {
          if (!closed || !complete) return;
          if (complete.error) reject(new Error('Ego Lite: ' + (complete.stderr.trim() || String((complete.error as NodeJS.ErrnoException).code || 'CLI failed'))));
          else resolve(complete.stdout + '\n' + complete.stderr);
        };
        const child = execFile(this.executable, ['nodejs', '-e', script], { encoding: 'utf8', timeout: 60_000, maxBuffer: 12 * 1024 * 1024, signal }, (error, stdout, stderr) => {
          complete = { error, stdout, stderr }; settle();
        });
        child.once('close', () => { closed = true; settle(); });
      });
      const line = stdout.split(/\r?\n/).reverse().find(line => line.startsWith('IEXA_EGO_RESULT='));
      if (!line) throw new Error('Ego Lite did not return an operation result.');
      const result = JSON.parse(line.slice('IEXA_EGO_RESULT='.length));
      const png = result.png;
      delete result.png;
      const imageData = png ? Buffer.from(png, 'base64') : undefined;
      if (imageData) result.imageSha256 = createHash('sha256').update(imageData).digest('hex');
      return { success: true, output: JSON.stringify(result), durationMs: Date.now() - started,
        metadata: { backend: 'ego-lite', taskSpaceId: result.taskSpaceId, page: result.page },
        ...(imageData ? { imageData, imageMimeType: 'image/png' } : {}) };
    } catch (error) {
      return { success: false, output: (error as Error).message, cancelled: signal?.aborted || undefined,
        durationMs: Date.now() - started, metadata: { backend: 'ego-lite' } };
    }
  }
}

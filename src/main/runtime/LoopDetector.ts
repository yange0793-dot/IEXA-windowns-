import { IexaError } from '../errors/IexaError';
import type { ToolExecutionResult } from '../providers/types';
import { createHash } from 'crypto';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, canonical(child)]));
  return value;
}

export class LoopDetector {
  private recent: string[] = [];
  constructor(private readonly maxRepeat = 3, private readonly windowSize = 12) {
    if (!Number.isSafeInteger(maxRepeat) || maxRepeat < 1 || !Number.isSafeInteger(windowSize) || windowSize < maxRepeat + 1) {
      throw new IexaError('LOOP_CONFIG', 'CONFIG', 'Loop detector limits are invalid.');
    }
  }
  reset(): void { this.recent = []; }
  observesResult(name: string, args: Record<string, unknown>): boolean {
    return ['wait_agent', 'file_stat', 'file_read', 'grep', 'glob', 'memory_get', 'project_instructions',
      'web_search', 'browser_fetch', 'job_list', 'job_output', 'bot_list', 'schedule_list'].includes(name)
      || (name === 'goal' && args.action === 'get')
      || (name === 'shell_session' && ['read', 'list'].includes(String(args.action)))
      || (name === 'browser_control' && ['pages', 'snapshot', 'screenshot'].includes(String(args.action)))
      || (name === 'desktop_control' && ['list_windows', 'observe', 'frame', 'session_state', 'find_element', 'read_focused', 'wait', 'wait_change'].includes(String(args.action || 'observe')));
  }
  record(name: string, args: Record<string, unknown>, result?: Pick<ToolExecutionResult, 'success' | 'output'>): void {
    if (name === 'wait_agent' && result?.success) {
      try {
        const wait = JSON.parse(result.output);
        // Pending waits leave children running and must not evict other tools' history.
        if (wait?.timedOut === true && Array.isArray(wait.agents) && wait.agents.length === 0) return;
      } catch { /* Malformed wait results remain subject to repeat detection. */ }
    }
    const { tool_title: _title, ...input } = args;
    const progress = result && this.observesResult(name, args)
      ? `:${result.success}:${createHash('sha256').update(result.output).digest('hex')}` : '';
    const key = `${name}:${JSON.stringify(canonical(input))}${progress}`;
    this.recent.push(key);
    if (this.recent.length > this.windowSize) this.recent.shift();
    if (this.recent.filter((item) => item === key).length > this.maxRepeat) {
      throw new IexaError('LOOP_DETECTED', 'RUNTIME', `检测到工具 ${name} 重复调用，任务已停止。`);
    }
  }
}

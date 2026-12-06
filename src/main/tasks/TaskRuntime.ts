// =============================================================================
// Scheduled-task runtime assembly.
//
// The scheduler itself is transport-agnostic; this module gives it the three
// things only the server knows: how to open a conversation, how to pin its
// model, and how to send a prompt through the ordinary chat endpoint. Keeping
// the assembly here is what stops server.ts from becoming the scheduler's home.
// =============================================================================
import { TaskScheduler } from './Scheduler';
import { readSSEFrames } from '../providers/stream-utils';

interface TaskProfile {
  id: string;
  name?: string;
  model: string;
}

interface TaskSession {
  id: string;
  title: string;
}

interface TaskSessionStore {
  sessions: TaskSession[];
  activeSessionId: string;
}

export interface TaskRuntimeDeps {
  file: string;
  /** Resolved after listen(); null while the port or token is not ready. */
  endpoint(): { baseUrl: string; token: string } | null;
  loadSettings(): { profiles: TaskProfile[] };
  loadSessionStore(): TaskSessionStore;
  saveSessionStore(store: TaskSessionStore): void;
  saveMessages(sessionId: string, messages: unknown[]): Promise<void>;
  getProjectRoot(): string | null;
  // The session-record builder lives in server.ts and keeps evolving there;
  // these two adapters are intentionally loose so it stays the single owner.
  modelBindingForProfile(profile: any): any;
  broadcastSessionEvent(event: string, data: unknown): void;
}

export function createTaskScheduler(deps: TaskRuntimeDeps): TaskScheduler {
  return new TaskScheduler({
    file: deps.file,
    host: {
      createSession: async ({ title, profileId }) => {
        const store = deps.loadSessionStore() as any;
        const profile = deps.loadSettings().profiles.find((item) => item.id === profileId) || null;
        const now = Date.now();
        const projectRoot = deps.getProjectRoot();
        const session: any = {
          id: `sess_${now}_${Math.random().toString(36).slice(2, 6)}`,
          title: title || '定时任务',
          titleSource: 'manual',
          titleGenAttempts: 0,
          created: now,
          updated: now,
          messageCount: 0,
          modelBinding: profile ? deps.modelBindingForProfile(profile) : undefined,
          projectRoot: projectRoot || '',
          projectName: projectRoot ? require('path').basename(projectRoot) : '无项目',
          pinned: false,
        };
        store.sessions.push(session);
        store.activeSessionId = session.id;
        deps.saveSessionStore(store);
        await deps.saveMessages(session.id, []);
        deps.broadcastSessionEvent('session_changed', { sessionId: session.id, reason: 'created', session });
        return session.id as string;
      },
      bindSession: (sessionId, profileId) => {
        const store = deps.loadSessionStore() as any;
        const session = store.sessions.find((item: TaskSession) => item.id === sessionId);
        if (!session) throw new Error('会话已不存在');
        const profile = deps.loadSettings().profiles.find((item) => item.id === profileId);
        if (!profile) throw new Error('模型已不存在');
        const binding = deps.modelBindingForProfile(profile);
        if (!session.modelSelectionRequired && session.modelBinding?.profileId === binding.profileId && session.modelBinding?.model === binding.model) return;
        session.modelBinding = binding;
        session.modelSelectionRequired = false;
        deps.saveSessionStore(store);
      },
      sendPrompt: async (sessionId, prompt) => {
        const endpoint = deps.endpoint();
        if (!endpoint) throw new Error('本地服务尚未就绪');
        const signal = AbortSignal.timeout(30 * 60_000);
        const response = await fetch(`${endpoint.baseUrl}/api/chat`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${endpoint.token}`,
            'Content-Type': 'application/json',
            'X-IEXA-Scheduled': '1',
          },
          body: JSON.stringify({ sessionId, message: prompt }),
          // A provider that never closes its stream must not pin the task as
          // running forever; the cap is generous because real turns can be long.
          signal,
        });
        if (!response.ok) {
          const raw = await response.text().catch(() => '');
          let detail = raw;
          try { detail = JSON.parse(raw).error || raw; } catch { /* plain text body */ }
          throw new Error(detail || `请求失败（${response.status}）`);
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error('定时任务响应没有事件流，未收到 done 完成终态');
        let completed = false;
        try {
          for await (const frame of readSSEFrames(reader, signal)) {
            if (frame.event === 'cancelled') throw new Error('定时任务执行已取消');
            if (frame.event === 'paused') throw new Error('定时任务执行已暂停，尚未完成');
            if (frame.event === 'error') {
              let detail = frame.data;
              try {
                const error = JSON.parse(frame.data);
                detail = typeof error?.message === 'string' ? error.message
                  : typeof error?.error === 'string' ? error.error : frame.data;
              } catch { /* Preserve a plain-text error from the chat endpoint. */ }
              throw new Error(`定时任务执行失败：${detail || '聊天接口返回 error 事件'}`);
            }
            if (frame.event !== 'done') continue;
            let terminal: unknown;
            try { terminal = JSON.parse(frame.data); }
            catch { throw new Error('定时任务 done 终态不是有效 JSON'); }
            const stopReason = terminal && typeof terminal === 'object' && !Array.isArray(terminal)
              ? (terminal as Record<string, unknown>).stopReason : undefined;
            if (stopReason === 'maxTokens') throw new Error('定时任务输出达到上限（maxTokens），未完整完成');
            if (stopReason === 'refusal') throw new Error('定时任务被模型拒绝（refusal）');
            if (stopReason === 'toolUse') throw new Error('定时任务仍停在工具调用（toolUse），未收到完整完成结果');
            if (stopReason !== 'endTurn') throw new Error('定时任务 done 终态缺少有效 stopReason');
            completed = true;
          }
          if (!completed) throw new Error('定时任务事件流提前结束，未收到 done 完成终态');
        } finally {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    },
  });
}

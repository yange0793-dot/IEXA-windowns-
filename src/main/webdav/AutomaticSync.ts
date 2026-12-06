export interface AutomaticSyncOptions {
  enabled: () => boolean;
  sync: () => Promise<{ ok: boolean; error?: string }>;
  onError?: (error: Error) => void;
}

export interface AutomaticSyncStatus {
  running: boolean;
  pending: boolean;
  lastCompletedAt?: number;
  lastError?: string;
}

const SYNC_ERROR = 'Automatic WebDAV sync failed; check the local configuration and connection.';

export class AutomaticSync {
  private worker?: Promise<void>;
  private pending = false;
  private closed = false;
  private lastCompletedAt?: number;
  private lastError?: string;

  constructor(private readonly options: AutomaticSyncOptions) {}

  request(): void {
    if (this.closed) return;
    try {
      if (!this.options.enabled()) return;
    } catch {
      this.recordFailure();
      return;
    }
    this.pending = true;
    if (!this.worker) this.worker = Promise.resolve().then(() => this.drain());
  }

  async idle(): Promise<void> {
    while (this.worker) await this.worker;
  }

  status(): AutomaticSyncStatus {
    return {
      running: this.worker !== undefined,
      pending: this.pending,
      ...(this.lastCompletedAt !== undefined ? { lastCompletedAt: this.lastCompletedAt } : {}),
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.pending = false;
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending && !this.closed) {
        this.pending = false;
        try {
          if (!this.options.enabled()) continue;
          const result = await this.options.sync();
          if (result.ok) {
            this.lastCompletedAt = Date.now();
            this.lastError = undefined;
          } else this.recordFailure();
        } catch {
          this.recordFailure();
        }
      }
    } finally {
      this.worker = undefined;
    }
  }

  private recordFailure(): void {
    // Transport errors can include credentials, endpoint userinfo and response bodies.
    this.lastError = SYNC_ERROR;
    try {
      void Promise.resolve(this.options.onError?.(new Error(SYNC_ERROR))).catch(() => undefined);
    } catch { /* An observer cannot break the queue or expose its exception. */ }
  }
}

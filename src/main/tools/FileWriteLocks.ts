import * as path from 'path';
import { awaitOrAbort } from '../runtime/AbortWait';
/** Shared across FileTools instances and undo requests. Lock ordering prevents deadlock. */
const locks = new Map<string, Promise<void>>();
export async function withFileLocks<T>(paths: string[], work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const keys = [...new Set(paths.map(p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)))].sort();
  const releases: Array<() => void> = [];
  try {
    for (const key of keys) {
      signal?.throwIfAborted();
      const previous = locks.get(key) || Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      // A cancelled waiter still chains behind its predecessor. Releasing it
      // must not let the next writer bypass the lock that is already held.
      const current = previous.then(() => held);
      locks.set(key, current);
      releases.push(release);
      void current.then(() => { if (locks.get(key) === current) locks.delete(key); });
      await (signal ? awaitOrAbort(previous, signal) : previous);
    }
    signal?.throwIfAborted();
    return await work();
  } finally { for (const release of releases.reverse()) release(); }
}

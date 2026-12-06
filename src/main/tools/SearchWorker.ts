import { parentPort, workerData } from 'worker_threads';
import { SearchTools, SearchWorkerRequest } from './SearchTools';

const request = workerData as SearchWorkerRequest;
const tools = new SearchTools();
void tools[request.operation](request.args, request.workspaceDir, request.policy).then(
  result => parentPort!.postMessage(result),
  error => parentPort!.postMessage({ output: `Search failed: ${(error as Error).message}`, success: false }),
);

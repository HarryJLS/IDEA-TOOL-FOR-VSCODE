import { computeDiffChanges, computeInlineDiffs, splitLines } from '../git/diffHunks';
import type { DiffWorkerRequest, DiffWorkerResult } from '../diffTypes';

// 新请求到来时主页面终止旧 Worker，Myers 计算不会阻塞滚动或处理过期任务。
self.onmessage = (event: MessageEvent<DiffWorkerRequest>) => {
  const { id, original, modified, ignoreWhitespace } = event.data;
  const normalize = (text: string) => ignoreWhitespace
    ? splitLines(text).map(line => line.replace(/[\t ]+/g, '')).join('\n') : text;
  let result: DiffWorkerResult;
  try {
    const changes = computeDiffChanges(normalize(original), normalize(modified));
    const inline = computeInlineDiffs(original, modified, changes, ignoreWhitespace);
    result = { id, changes, inline };
  } catch (error) {
    result = { id, changes: [], error: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(result);
};

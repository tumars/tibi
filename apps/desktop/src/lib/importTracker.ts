import { rpc, type EventTable, type Params } from '../rpc';

export type ImportDoneEvent = EventTable['import.done'];
export type ImportProgressEvent = EventTable['import.progress'];

/**
 * 统一处理 documents.import 与 import.done / import.progress 的先到达竞态：
 * 部分导入（内置示例、重复文章、短文本）会在 RPC 返回 import_id 之前就触发 import.done。
 */
export function createImportTracker<T>(opts: {
  onProgress?: (meta: T, event: ImportProgressEvent) => void;
  onDone: (meta: T, event: ImportDoneEvent) => void;
  maxEarly?: number;
}) {
  const maxEarly = opts.maxEarly ?? 20;
  const pending = new Map<string, T>();
  const earlyDone = new Map<string, ImportDoneEvent>();
  let starting = 0;

  const offProgress = opts.onProgress
    ? rpc.on('import.progress', d => {
        const meta = pending.get(d.import_id);
        if (meta !== undefined) opts.onProgress!(meta, d);
      })
    : undefined;

  const offDone = rpc.on('import.done', d => {
    const meta = pending.get(d.import_id);
    if (meta !== undefined) {
      pending.delete(d.import_id);
      opts.onDone(meta, d);
      return;
    }
    if (starting > 0) {
      earlyDone.set(d.import_id, d);
      if (earlyDone.size > maxEarly) earlyDone.delete(earlyDone.keys().next().value!);
    }
  });

  return {
    async start(params: Params<'documents.import'>, meta: T): Promise<string> {
      starting++;
      try {
        const { import_id } = await rpc.call('documents.import', params);
        const early = earlyDone.get(import_id);
        if (early) {
          earlyDone.delete(import_id);
          opts.onDone(meta, early);
        } else {
          pending.set(import_id, meta);
        }
        return import_id;
      } finally {
        starting = Math.max(0, starting - 1);
      }
    },
    dispose() {
      offProgress?.();
      offDone();
      pending.clear();
      earlyDone.clear();
    },
  };
}

/** 一次性提交并跟踪单次导入：自动处理早到事件与超时/手动清理 */
export function startTrackedImport(
  params: Params<'documents.import'>,
  callbacks: {
    onDone: (event: ImportDoneEvent) => void;
    onError: (err: unknown) => void;
    timeoutMs?: number;
  },
): () => void {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    if (settled) return false;
    settled = true;
    if (timer) { clearTimeout(timer); timer = undefined; }
    tracker.dispose();
    return true;
  };
  const tracker = createImportTracker<true>({
    onDone: (_, event) => {
      if (finish()) callbacks.onDone(event);
    },
  });
  if (callbacks.timeoutMs) timer = setTimeout(() => { finish(); }, callbacks.timeoutMs);
  void tracker.start(params, true).catch(err => {
    if (finish()) callbacks.onError(err);
  });
  return () => { finish(); };
}

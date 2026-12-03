import { create } from 'zustand';
import { tl } from '../lib/i18n';
import { createImportTracker } from '../lib/importTracker';
import { errorInfo, rpc, type EventTable, type Params } from '../rpc';
import { useAudio } from './audio';

/**
 * 全局电台音频下载状态：
 * - 统一订阅 Core 的 media.progress 事件并追踪进行中的 documents.ensureMedia / documents.import(download: true)
 * - 跨页面共享状态（电台列表、已收藏、单集预览、书架、听读页播放器），切页/切筛选不丢进度
 * - 记录刚下载完成的 media_path，消除下载完成到 documents.get 刷新之间的状态闪烁
 */
export interface MediaDownloadEntry {
  status: 'downloading' | 'error';
  loaded?: number;
  total?: number;
  pct?: number;
  label?: string;
  error?: string;
}

interface MediaDownloadsState {
  /** 按 document_id 索引的下载状态（进行中或失败） */
  byDoc: Record<string, MediaDownloadEntry>;
  /** 按列表条目键（feed item id / preview guid）索引的首次导入下载状态 */
  byItem: Record<string, MediaDownloadEntry>;
  /** 刚完成下载的 document_id → media_path，用于在列表/详情重拉前即时展示“已下载” */
  completedDocs: Record<string, string>;
  /** 首次导入下载完成的 itemKey → document_id */
  completedItems: Record<string, string>;

  downloadDoc(docId: string, opts?: { force?: boolean }): Promise<{ media_path?: string; media_url?: string; duration_ms?: number }>;
  downloadItem(itemKey: string, params: Params<'documents.import'>): Promise<EventTable['import.done']>;
  clearError(idOrKey: string): void;
  markRemoved(docId: string, itemKey?: string): void;
  clearCompleted(): void;
}

export function formatDownloadLabel(entry: MediaDownloadEntry): string {
  if (entry.status === 'error') return tl('下载失败');
  if (entry.pct !== undefined) return tl('下载中 {pct}%', { pct: entry.pct });
  if (entry.loaded && entry.loaded > 0) return tl('下载中 {mb} MB', { mb: (entry.loaded / (1 << 20)).toFixed(1) });
  if (entry.label) return entry.label;
  return tl('正在下载…');
}

function parsePctFromLabel(label: string): number | undefined {
  const m = label.match(/(\d{1,3})%/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.min(99, Math.max(0, n)) : undefined;
}

const inflightDocs = new Map<string, Promise<{ media_path?: string; media_url?: string; duration_ms?: number }>>();
const inflightItems = new Map<string, Promise<EventTable['import.done']>>();
const itemResolvers = new Map<string, { resolve: (ev: EventTable['import.done']) => void; reject: (err: unknown) => void }>();

let eventsBound = false;
let importTracker: ReturnType<typeof createImportTracker<string>> | undefined;

export function bindMediaDownloadEvents() {
  if (eventsBound) return;
  eventsBound = true;

  rpc.on('media.progress', ev => {
    if (ev.status === 'downloading') {
      useMediaDownloads.setState(s => ({
        byDoc: {
          ...s.byDoc,
          [ev.document_id]: {
            status: 'downloading',
            loaded: ev.loaded,
            total: ev.total,
            pct: ev.pct,
          },
        },
      }));
      return;
    }

    if (ev.status === 'done') {
      if (ev.media_path) useAudio.getState().clearLocalBroken(ev.media_path);
      useMediaDownloads.setState(s => {
        const nextByDoc = { ...s.byDoc };
        delete nextByDoc[ev.document_id];
        return {
          byDoc: nextByDoc,
          completedDocs: ev.media_path
            ? { ...s.completedDocs, [ev.document_id]: ev.media_path }
            : s.completedDocs,
        };
      });
      return;
    }

    useMediaDownloads.setState(s => ({
      byDoc: {
        ...s.byDoc,
        [ev.document_id]: {
          status: 'error',
          error: ev.error || tl('下载失败'),
        },
      },
    }));
  });

  importTracker = createImportTracker<string>({
    onProgress: (itemKey, ev) => {
      const pct = parsePctFromLabel(ev.label);
      useMediaDownloads.setState(s => ({
        byItem: {
          ...s.byItem,
          [itemKey]: {
            status: 'downloading',
            label: ev.label,
            ...(pct !== undefined ? { pct } : {}),
          },
        },
      }));
    },
    onDone: (itemKey, ev) => {
      const res = itemResolvers.get(itemKey);
      itemResolvers.delete(itemKey);
      inflightItems.delete(itemKey);
      if (ev.ok) {
        useMediaDownloads.setState(s => {
          const nextByItem = { ...s.byItem };
          delete nextByItem[itemKey];
          return {
            byItem: nextByItem,
            ...(ev.document_id ? { completedItems: { ...s.completedItems, [itemKey]: ev.document_id } } : {}),
          };
        });
      } else {
        useMediaDownloads.setState(s => ({
          byItem: {
            ...s.byItem,
            [itemKey]: {
              status: 'error',
              error: ev.error || tl('下载失败'),
            },
          },
        }));
      }
      res?.resolve(ev);
    },
  });
}

export const useMediaDownloads = create<MediaDownloadsState>((set) => ({
  byDoc: {},
  byItem: {},
  completedDocs: {},
  completedItems: {},

  downloadDoc(docId, opts) {
    bindMediaDownloadEvents();
    const existing = inflightDocs.get(docId);
    if (existing) return existing;

    set(s => ({
      byDoc: { ...s.byDoc, [docId]: { status: 'downloading', loaded: 0 } },
    }));

    const task = rpc.call('documents.ensureMedia', { id: docId, ...(opts?.force ? { force: true } : {}) })
      .then(r => {
        if (r.media_path) useAudio.getState().clearLocalBroken(r.media_path);
        set(s => {
          const nextByDoc = { ...s.byDoc };
          delete nextByDoc[docId];
          return {
            byDoc: nextByDoc,
            completedDocs: r.media_path
              ? { ...s.completedDocs, [docId]: r.media_path }
              : s.completedDocs,
          };
        });
        return r;
      })
      .catch(err => {
        const msg = errorInfo(err).message;
        set(s => ({
          byDoc: { ...s.byDoc, [docId]: { status: 'error', error: msg } },
        }));
        throw err;
      })
      .finally(() => {
        if (inflightDocs.get(docId) === task) inflightDocs.delete(docId);
      });

    inflightDocs.set(docId, task);
    return task;
  },

  downloadItem(itemKey, params) {
    bindMediaDownloadEvents();
    const existing = inflightItems.get(itemKey);
    if (existing) return existing;

    set(s => ({
      byItem: { ...s.byItem, [itemKey]: { status: 'downloading', label: tl('正在下载…') } },
    }));

    const task = new Promise<EventTable['import.done']>((resolve, reject) => {
      itemResolvers.set(itemKey, { resolve, reject });
      void importTracker!.start(params, itemKey).catch(err => {
        itemResolvers.delete(itemKey);
        inflightItems.delete(itemKey);
        const msg = errorInfo(err).message;
        set(s => ({
          byItem: { ...s.byItem, [itemKey]: { status: 'error', error: msg } },
        }));
        reject(err);
      });
    });

    inflightItems.set(itemKey, task);
    return task;
  },

  clearError(idOrKey) {
    set(s => {
      let changed = false;
      const nextByDoc = { ...s.byDoc };
      const nextByItem = { ...s.byItem };
      if (nextByDoc[idOrKey]?.status === 'error') { delete nextByDoc[idOrKey]; changed = true; }
      if (nextByItem[idOrKey]?.status === 'error') { delete nextByItem[idOrKey]; changed = true; }
      return changed ? { byDoc: nextByDoc, byItem: nextByItem } : s;
    });
  },

  markRemoved(docId, itemKey) {
    set(s => {
      const nextByDoc = { ...s.byDoc };
      const nextCompletedDocs = { ...s.completedDocs };
      const nextCompletedItems = { ...s.completedItems };
      delete nextByDoc[docId];
      delete nextCompletedDocs[docId];
      if (itemKey) {
        delete nextCompletedItems[itemKey];
      } else {
        for (const [k, v] of Object.entries(nextCompletedItems)) {
          if (v === docId) delete nextCompletedItems[k];
        }
      }
      return { byDoc: nextByDoc, completedDocs: nextCompletedDocs, completedItems: nextCompletedItems };
    });
  },

  clearCompleted() {
    set({ completedDocs: {}, completedItems: {} });
  },
}));

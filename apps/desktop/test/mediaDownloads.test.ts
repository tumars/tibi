import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Map<string, Set<(data: unknown) => void>>();
const callMock = vi.fn();
const clearLocalBrokenMock = vi.fn();

vi.mock('../src/rpc', () => ({
  rpc: {
    call: (...args: unknown[]) => callMock(...args),
    on: (ev: string, fn: (data: unknown) => void) => {
      let set = listeners.get(ev);
      if (!set) { set = new Set(); listeners.set(ev, set); }
      set.add(fn);
      return () => set!.delete(fn);
    },
  },
  errorInfo: (e: unknown) => ({ message: e instanceof Error ? e.message : String(e), code: 'internal' }),
}));

vi.mock('../src/store/audio', () => ({
  useAudio: {
    getState: () => ({ clearLocalBroken: clearLocalBrokenMock }),
  },
}));

function emit(ev: string, data: unknown) {
  for (const fn of [...(listeners.get(ev) ?? [])]) fn(data);
}

describe('全局电台音频下载状态（store/mediaDownloads）', () => {
  beforeEach(() => {
    vi.resetModules();
    listeners.clear();
    callMock.mockReset();
    clearLocalBrokenMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('downloadDoc 追踪实时进度、防重入，并在完成后记录 completedDocs 与解除本地失效态', async () => {
    let resolveRpc!: (v: unknown) => void;
    callMock.mockImplementation(() => new Promise(res => { resolveRpc = res; }));

    const { useMediaDownloads, formatDownloadLabel } = await import('../src/store/mediaDownloads');
    const p1 = useMediaDownloads.getState().downloadDoc('doc-1');
    const p2 = useMediaDownloads.getState().downloadDoc('doc-1');
    expect(p1).toBe(p2);
    expect(callMock).toHaveBeenCalledTimes(1);
    expect(useMediaDownloads.getState().byDoc['doc-1']).toEqual({ status: 'downloading', loaded: 0 });

    emit('media.progress', { document_id: 'doc-1', status: 'downloading', loaded: 512 * 1024, total: 2 * 1024 * 1024, pct: 25 });
    expect(useMediaDownloads.getState().byDoc['doc-1']).toMatchObject({ status: 'downloading', pct: 25 });
    expect(formatDownloadLabel(useMediaDownloads.getState().byDoc['doc-1']!)).toContain('25%');

    resolveRpc({ media_path: 'media:podcasts/doc-1.mp3' });
    await p1;

    expect(useMediaDownloads.getState().byDoc['doc-1']).toBeUndefined();
    expect(useMediaDownloads.getState().completedDocs['doc-1']).toBe('media:podcasts/doc-1.mp3');
    expect(clearLocalBrokenMock).toHaveBeenCalledWith('media:podcasts/doc-1.mp3');

    useMediaDownloads.getState().markRemoved('doc-1');
    expect(useMediaDownloads.getState().completedDocs['doc-1']).toBeUndefined();
  });

  it('downloadDoc 失败时保留错误态以便界面展示重试按钮', async () => {
    callMock.mockRejectedValueOnce(new Error('网络超时'));
    const { useMediaDownloads, formatDownloadLabel } = await import('../src/store/mediaDownloads');

    await expect(useMediaDownloads.getState().downloadDoc('doc-err')).rejects.toThrow('网络超时');
    const entry = useMediaDownloads.getState().byDoc['doc-err'];
    expect(entry).toEqual({ status: 'error', error: '网络超时' });
    expect(formatDownloadLabel(entry!)).toBe('下载失败');

    useMediaDownloads.getState().clearError('doc-err');
    expect(useMediaDownloads.getState().byDoc['doc-err']).toBeUndefined();
  });

  it('downloadItem 追踪首次导入下载进度百分比与完成/失败状态', async () => {
    callMock.mockResolvedValueOnce({ import_id: 'imp-1' });
    const { useMediaDownloads } = await import('../src/store/mediaDownloads');

    const promise = useMediaDownloads.getState().downloadItem('item-1', {
      source: { type: 'podcast_item', id: 'item-1' },
      download: true,
      shelve: false,
      mark_seen: false,
    });
    await Promise.resolve();

    emit('import.progress', { import_id: 'imp-1', title: 'Ep 1', label: '正在下载音频 64%', origin: 'user' });
    expect(useMediaDownloads.getState().byItem['item-1']).toMatchObject({
      status: 'downloading',
      label: '正在下载音频 64%',
      pct: 64,
    });

    emit('import.done', { import_id: 'imp-1', title: 'Ep 1', origin: 'user', ok: true, document_id: 'doc-99' });
    const done = await promise;
    expect(done.ok).toBe(true);
    expect(useMediaDownloads.getState().byItem['item-1']).toBeUndefined();
    expect(useMediaDownloads.getState().completedItems['item-1']).toBe('doc-99');
  });

  it('downloadItem 在导入下载失败时写入错误态', async () => {
    callMock.mockResolvedValueOnce({ import_id: 'imp-2' });
    const { useMediaDownloads } = await import('../src/store/mediaDownloads');

    const promise = useMediaDownloads.getState().downloadItem('item-2', {
      source: { type: 'podcast_item', id: 'item-2' },
      download: true,
      shelve: false,
      mark_seen: false,
    });
    await Promise.resolve();

    emit('import.done', { import_id: 'imp-2', title: 'Ep 2', origin: 'user', ok: false, error: '音频下载失败（404）' });
    const done = await promise;
    expect(done.ok).toBe(false);
    expect(useMediaDownloads.getState().byItem['item-2']).toEqual({ status: 'error', error: '音频下载失败（404）' });
  });
});

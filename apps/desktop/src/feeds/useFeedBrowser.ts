import type { FeedItemView, FeedKind, FeedView } from '@tibi/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { tl } from '../lib/i18n';
import { createImportTracker } from '../lib/importTracker';
import { errorInfo, rpc, type EventTable, type Params } from '../rpc';
import { toast } from '../store/ui';

export type FeedFilter = 'unread' | 'all' | 'saved' | 'transcript' | 'favorite';

export interface ImportItemOptions {
  shelve?: boolean;
  favorite?: boolean;
  download?: boolean;
  markSeen?: boolean;
}

export interface UseFeedBrowserOptions<F extends FeedFilter> {
  kind: FeedKind;
  filter: F;
  pageSize?: number;
  autoBoot?: boolean;
  dismissToast: string;
  refreshFailToast: (n: number) => string;
}

/**
 * 订阅与电台共用的列表状态（分页、源切换、刷新、条目导入追踪、收进书架、忽略/撤销）。
 * 修复了 import.done 早于 documents.import 返回的竞态，以及在 setState updater 内触发副作用的问题。
 */
export function useFeedBrowser<F extends FeedFilter>({
  kind,
  filter,
  pageSize = 30,
  autoBoot = false,
  dismissToast,
  refreshFailToast,
}: UseFeedBrowserOptions<F>) {
  const nav = useNavigate();
  const navRef = useRef(nav);
  navRef.current = nav;
  const [params, setParams] = useSearchParams();
  const feedId = params.get('feed') ?? undefined;
  const folder = params.get('folder') ?? undefined;
  const [feeds, setFeeds] = useState<FeedView[]>([]);
  const [feedsLoaded, setFeedsLoaded] = useState(false);
  const [items, setItems] = useState<FeedItemView[]>();
  const [count, setCount] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const key = `${feedId}|${folder}|${filter}`;
  const keyRef = useRef(key);
  keyRef.current = key;
  const [pg, setPg] = useState({ key, n: 0 });
  const page = pg.key === key ? pg.n : 0;
  const pageRef = useRef(page);
  pageRef.current = page;
  const scroller = useRef<HTMLDivElement>(null);
  const asOf = useRef(0);
  const feedsSeq = useRef(0);
  const itemsSeq = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const trackerRef = useRef<ReturnType<typeof createImportTracker<{ item: string; open: boolean; shelve: boolean; favorite?: boolean; download?: boolean; markSeen: boolean }>> | undefined>(undefined);
  const itemsLenRef = useRef(-1);
  itemsLenRef.current = items ? items.length : -1;
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const loadFeeds = useCallback(() => {
    const seq = ++feedsSeq.current;
    return rpc.call('feeds.list', { kind }).then(
      list => { if (seq === feedsSeq.current) { setFeeds(list); setFeedsLoaded(true); } },
      () => { if (seq === feedsSeq.current) { setFeeds([]); setFeedsLoaded(true); } },
    );
  }, [kind]);
  const loadItems = useCallback(async () => {
    const seq = ++itemsSeq.current;
    setLoadError(undefined);
    try {
      if (!page) asOf.current = Date.now();
      const r = await rpc.call('feeds.items', {
        kind,
        feed_id: feedId,
        folder,
        filter,
        ...(page ? { cursor: String(page * pageSize), as_of: asOf.current } : {}),
        limit: pageSize,
      });
      if (seq !== itemsSeq.current) return;
      if (r.items.length === 0 && page > 0) {
        setPg({ key, n: Math.max(0, Math.ceil(r.total / pageSize) - 1) });
        return;
      }
      setItems(r.items);
      setCount(r.total ?? page * pageSize + r.items.length + (r.next_cursor ? 1 : 0));
    } catch (e) {
      if (seq !== itemsSeq.current) return;
      setLoadError(errorInfo(e).message);
      setItems([]);
      setCount(0);
    }
  }, [kind, feedId, folder, filter, page, pageSize, key]);

  useEffect(() => { void loadFeeds(); }, [loadFeeds]);
  useEffect(() => { void loadItems(); }, [loadItems]);

  const turn = useCallback((n: number) => {
    setPg({ key, n });
    scroller.current?.scrollTo({ top: 0 });
  }, [key]);

  const restart = useCallback(async () => {
    if (page) turn(0);
    else await loadItems();
  }, [page, turn, loadItems]);

  const refresh = useCallback(async () => {
    const startedKey = keyRef.current;
    const startedPage = pageRef.current;
    setRefreshing(true);
    try {
      const r = await rpc.call('feeds.refresh', { ...(feedId ? { feed_ids: [feedId] } : { kind }), force: true });
      await loadFeeds();
      if (keyRef.current === startedKey && pageRef.current === startedPage) await restart();
      if (r.failed) toast(refreshFailToast(r.failed));
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    } finally {
      setRefreshing(false);
    }
  }, [feedId, kind, loadFeeds, restart, refreshFailToast]);

  const autoBooted = useRef(false);
  useEffect(() => {
    if (!autoBoot || autoBooted.current || !feeds.length || items === undefined) return;
    if (feeds.every(f => !f.last_ok_at) && items.length === 0) {
      autoBooted.current = true;
      void refresh();
    }
  }, [autoBoot, feeds, items, refresh]);

  useEffect(() => rpc.on('data.changed', d => {
    if (d.table !== 'feeds' && d.table !== 'feed_items') return;
    void loadFeeds();
    if (itemsLenRef.current === 0 || filterRef.current === 'favorite' || filterRef.current === 'saved') void loadItems();
  }), [loadFeeds, loadItems]);

  const finishImport = useCallback((p: { item: string; open: boolean; shelve: boolean; favorite?: boolean; download?: boolean; markSeen: boolean }, d: EventTable['import.done']) => {
    setBusy(b => { const n = { ...b }; delete n[p.item]; return n; });
    if (!d.ok) return;
    setItems(cur => cur?.map(i => (i.id === p.item ? {
      ...i,
      state: p.shelve ? 'saved' : p.markSeen ? (i.state === 'new' ? 'seen' : i.state) : i.state,
      document_id: d.document_id ?? i.document_id,
      in_library: p.shelve || i.in_library,
      ...(p.favorite ? { is_favorite: true } : {}),
      ...(p.download ? { media_downloaded: true } : {}),
    } : i)));
    if (p.open && d.document_id) navRef.current(`/read/${d.document_id}`);
  }, []);

  useEffect(() => {
    const tracker = createImportTracker<{ item: string; open: boolean; shelve: boolean; favorite?: boolean; download?: boolean; markSeen: boolean }>({
      onProgress: (p, d) => setBusy(b => ({ ...b, [p.item]: d.label })),
      onDone: finishImport,
    });
    trackerRef.current = tracker;
    return () => { tracker.dispose(); trackerRef.current = undefined; };
  }, [finishImport]);

  const shelve = useCallback(async (it: FeedItemView) => {
    if (!it.document_id) return;
    try {
      await rpc.call('documents.update', { id: it.document_id, patch: { shelved: true } });
      setItems(cur => cur?.map(i => (i.id === it.id ? { ...i, in_library: true } : i)));
      toast(tl('已放进书架：{title}', { title: it.title }));
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  }, []);

  const openOrImport = useCallback(async (
    it: FeedItemView,
    open: boolean,
    source: Params<'documents.import'>['source'],
    initialLabel: string,
    opts?: ImportItemOptions,
  ) => {
    const shelveDoc = opts?.shelve ?? !open;
    const markSeen = opts?.markSeen ?? (open || shelveDoc);
    if (it.document_id && open && !opts?.download) {
      if (it.state === 'new' && markSeen) {
        setItems(cur => cur?.map(i => (i.id === it.id ? { ...i, state: 'seen' } : i)));
        void rpc.call('feeds.mark', { ids: [it.id], state: 'seen' }).catch(() => undefined);
      }
      navRef.current(`/read/${it.document_id}`);
      return;
    }
    if (it.document_id && !open && shelveDoc && !opts?.download && !opts?.favorite) { await shelve(it); return; }
    if (busy[it.id] || !trackerRef.current) return;
    setBusy(b => ({ ...b, [it.id]: initialLabel }));
    try {
      await trackerRef.current.start({
        source,
        shelve: shelveDoc,
        ...(opts?.favorite ? { favorite: true } : {}),
        ...(opts?.download ? { download: true } : {}),
        ...(markSeen ? {} : { mark_seen: false }),
      }, { item: it.id, open, shelve: shelveDoc, favorite: opts?.favorite, download: opts?.download, markSeen });
    } catch (e) {
      setBusy(b => { const n = { ...b }; delete n[it.id]; return n; });
      toast(errorInfo(e).message, { kind: 'err' });
    }
  }, [busy, shelve]);

  const dismiss = useCallback(async (it: FeedItemView) => {
    const startedKey = keyRef.current;
    try {
      const r = await rpc.call('feeds.mark', { ids: [it.id], state: 'dismissed' });
      setItems(cur => cur?.filter(i => i.id !== it.id));
      if (r.undo) {
        toast(dismissToast, {
          action: {
            label: tl('撤销'),
            run: () => void rpc.call('system.undo', { undo_id: r.undo!.undo_id }).then(
              () => { if (keyRef.current === startedKey) void loadItems(); },
              e => toast(errorInfo(e).message, { kind: 'err' }),
            ),
          },
        });
      }
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  }, [dismissToast, loadItems]);

  const pickFeed = useCallback((id?: string, fld?: string) => {
    const next = new URLSearchParams();
    if (id) next.set('feed', id);
    if (fld) next.set('folder', fld);
    setParams(next);
  }, [setParams]);

  return {
    feedId,
    folder,
    feeds,
    feedsLoaded,
    items,
    setItems,
    count,
    loadError,
    key,
    page,
    scroller,
    refreshing,
    busy,
    loadFeeds,
    loadItems,
    turn,
    restart,
    refresh,
    openOrImport,
    dismiss,
    pickFeed,
  };
}

import type { FeedView, PodcastPreviewEpisode, PodcastPreviewResult } from '@tibi/core';
import { AlertCircle, BookmarkPlus, Captions, Check, CheckCircle2, Clock, Download, ExternalLink, Headphones, LoaderCircle, Plus, RotateCw, Star } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { CoverArt } from '../components/CoverArt';
import { Modal } from '../components/Modal';
import { Badge } from '../components/ui';
import { openSource } from '../lib/contextActions';
import { tl } from '../lib/i18n';
import { createImportTracker } from '../lib/importTracker';
import { fmtClock } from '../lib/mediaSrc';
import { fmtAgo } from '../lib/util';
import { errorInfo, rpc, type EventTable } from '../rpc';
import { formatDownloadLabel, useMediaDownloads } from '../store/mediaDownloads';
import { toast } from '../store/ui';

export interface PreviewSeed {
  title?: string;
  author?: string;
  artwork_url?: string;
  summary?: string;
  folder?: string;
  meta?: string[];
}

type PreviewImportMeta = { guid: string; open: boolean; shelve: boolean; favorite?: boolean; download?: boolean };

/**
 * 播客单集预览弹窗（19 §3.1）：只读拉取最近 8 集，支持免订阅直接下载试听、收藏单集与一键订阅。
 */
export function PodcastPreviewModal({
  url,
  initial,
  subscribed,
  onClose,
  onSubscribed,
}: {
  url: string;
  initial?: PreviewSeed;
  subscribed: boolean;
  onClose: () => void;
  onSubscribed: (f: FeedView) => void;
}) {
  const nav = useNavigate();
  const [data, setData] = useState<PodcastPreviewResult>();
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string>();
  const [subbing, setSubbing] = useState(false);
  const [isSub, setIsSub] = useState(subscribed);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const dlByDoc = useMediaDownloads(s => s.byDoc);
  const dlByItem = useMediaDownloads(s => s.byItem);
  const completedDocs = useMediaDownloads(s => s.completedDocs);
  const completedItems = useMediaDownloads(s => s.completedItems);
  const trackerRef = useRef<ReturnType<typeof createImportTracker<PreviewImportMeta>> | undefined>(undefined);

  useEffect(() => { setIsSub(subscribed); }, [subscribed]);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(undefined);
    try {
      const r = await rpc.call('podcasts.preview', { url, limit: 8 });
      setData(r);
      if (r.subscribed) setIsSub(true);
    } catch (e) {
      setErr(errorInfo(e).message);
    } finally {
      setLoading(false);
    }
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  const finishImport = useCallback((p: PreviewImportMeta, d: EventTable['import.done']) => {
    setBusy(b => { const n = { ...b }; delete n[p.guid]; return n; });
    if (!d.ok) return;
    if (d.document_id) {
      setData(cur => cur ? {
        ...cur,
        episodes: cur.episodes.map(e => (e.guid === p.guid ? {
          ...e,
          document_id: d.document_id,
          in_library: p.shelve || e.in_library,
          ...(p.favorite ? { is_favorite: true } : {}),
          ...(p.download ? { media_downloaded: true } : {}),
        } : e)),
      } : cur);
      if (p.open) { onClose(); nav(`/read/${d.document_id}`); }
    }
  }, [nav, onClose]);

  useEffect(() => {
    const tracker = createImportTracker<PreviewImportMeta>({
      onProgress: (p, d) => setBusy(b => ({ ...b, [p.guid]: d.label })),
      onDone: finishImport,
    });
    trackerRef.current = tracker;
    return () => { tracker.dispose(); trackerRef.current = undefined; };
  }, [finishImport]);

  const subscribe = async () => {
    if (isSub || subbing) return;
    setSubbing(true);
    try {
      const feedUrl = data?.feed_url || url;
      const f = await rpc.call('feeds.add', {
        url: feedUrl,
        title: data?.title || initial?.title,
        folder: initial?.folder || undefined,
        kind: 'podcast',
      });
      setIsSub(true);
      toast(tl('已订阅电台 {title}', { title: f.title }));
      onSubscribed(f);
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    } finally {
      setSubbing(false);
    }
  };

  const startImport = async (ep: PodcastPreviewEpisode, meta: Omit<PreviewImportMeta, 'guid'>, initialLabel: string) => {
    if (busy[ep.guid] || !trackerRef.current) return;
    const feedUrl = data?.feed_url || url;
    setBusy(b => ({ ...b, [ep.guid]: initialLabel }));
    try {
      await trackerRef.current.start({
        source: { type: 'podcast_episode', feed_url: feedUrl, guid: ep.guid, title: ep.title },
        shelve: meta.shelve,
        ...(meta.favorite ? { favorite: true } : {}),
        ...(meta.download ? { download: true } : {}),
        mark_seen: meta.open || meta.shelve,
      }, { guid: ep.guid, ...meta });
    } catch (e) {
      setBusy(b => { const n = { ...b }; delete n[ep.guid]; return n; });
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const previewItemKey = (ep: PodcastPreviewEpisode) => `preview:${data?.feed_url || url}:${ep.guid}`;

  const downloadEpisode = async (ep: PodcastPreviewEpisode) => {
    const dlStore = useMediaDownloads.getState();
    const itemKey = previewItemKey(ep);
    const docId = ep.document_id ?? dlStore.completedItems[itemKey];
    const active = (docId ? dlStore.byDoc[docId] : undefined) ?? dlStore.byItem[itemKey];
    if (busy[ep.guid] || active?.status === 'downloading') return;
    if (docId) {
      try {
        await dlStore.downloadDoc(docId);
        setData(cur => cur ? {
          ...cur,
          episodes: cur.episodes.map(e => (e.guid === ep.guid ? { ...e, document_id: docId, media_downloaded: true } : e)),
        } : cur);
        toast(tl('已下载：{title}', { title: ep.title }));
      } catch (e) {
        toast(errorInfo(e).message, { kind: 'err' });
      }
      return;
    }
    const feedUrl = data?.feed_url || url;
    try {
      const done = await dlStore.downloadItem(itemKey, {
        source: { type: 'podcast_episode', feed_url: feedUrl, guid: ep.guid, title: ep.title },
        shelve: false,
        download: true,
        mark_seen: false,
      });
      if (done.ok && done.document_id) {
        setData(cur => cur ? {
          ...cur,
          episodes: cur.episodes.map(e => (e.guid === ep.guid ? { ...e, document_id: done.document_id, media_downloaded: true } : e)),
        } : cur);
      }
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const shelveEpisode = async (ep: PodcastPreviewEpisode) => {
    if (ep.document_id) {
      try {
        await rpc.call('documents.update', { id: ep.document_id, patch: { shelved: true } });
        setData(cur => cur ? { ...cur, episodes: cur.episodes.map(e => (e.guid === ep.guid ? { ...e, in_library: true } : e)) } : cur);
        toast(tl('已放进书架：{title}', { title: ep.title }));
      } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
      return;
    }
    await startImport(ep, { open: false, shelve: true }, tl('正在加入书架…'));
  };

  const toggleFavoriteEpisode = async (ep: PodcastPreviewEpisode) => {
    if (busy[ep.guid]) return;
    if (ep.document_id) {
      const next = !ep.is_favorite;
      try {
        await rpc.call('documents.update', { id: ep.document_id, patch: { is_favorite: next } });
        setData(cur => cur ? { ...cur, episodes: cur.episodes.map(e => (e.guid === ep.guid ? { ...e, is_favorite: next } : e)) } : cur);
        toast(next ? tl('已收藏节目，本地音频将长期保留') : tl('已取消收藏'));
      } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
      return;
    }
    await startImport(ep, { open: false, shelve: false, favorite: true }, tl('正在收藏…'));
  };

  const title = data?.title || initial?.title || tl('电台预览');
  const art = data?.artwork_url || initial?.artwork_url;
  const desc = initial?.summary || data?.description;

  return (
    <Modal
      open
      onOpenChange={o => { if (!o) onClose(); }}
      title={title}
      actions={<>
        {data?.site_url && <button className="btn" onClick={() => void openSource(data.site_url!)}><ExternalLink size={14} />{tl('节目官网')}</button>}
        <span className="sp" />
        <button className="btn" onClick={onClose}>{tl('关闭')}</button>
        <button className={`btn${isSub ? '' : ' pri'}`} disabled={isSub || subbing} onClick={() => void subscribe()}>
          {isSub ? <><Check size={14} />{tl('已订阅')}</> : subbing ? tl('订阅中…') : <><Plus size={14} />{tl('订阅电台')}</>}
        </button>
      </>}
    >
      <div className="pprev">
        <div className="pprev-head">
          <span className="pprev-art"><CoverArt src={art} size={24} /></span>
          <div className="pprev-meta">
            {initial?.author && <span className="lbl">{initial.author}</span>}
            {initial?.meta && initial.meta.length > 0 && (
              <div className="pprev-tags">
                {initial.meta.map(m => <Badge key={m}>{m}</Badge>)}
              </div>
            )}
            {desc && <p className="pprev-desc">{desc}</p>}
          </div>
        </div>

        <div className="pprev-subhead">
          <span>{tl('最近单集')}</span>
          <span className="lbl">{tl('不订阅也可直接下载单集试听，或点击星标收藏长期使用')}</span>
        </div>

        {loading && <div className="pprev-state lbl">{tl('正在加载单集预览…')}</div>}
        {err && !loading && (
          <div className="pprev-state">
            <span className="lbl bad">{err}</span>
            <button className="btn sm" onClick={() => void load()}>{tl('重试')}</button>
          </div>
        )}
        {!loading && !err && data && (
          <div className="pprev-list">
            {data.episodes.map(ep => {
              const itemKey = previewItemKey(ep);
              const docId = ep.document_id ?? completedItems[itemKey];
              const downloaded = Boolean(ep.media_downloaded || (docId && completedDocs[docId]) || completedItems[itemKey]);
              const dlState = (docId ? dlByDoc[docId] : undefined) ?? dlByItem[itemKey];
              const downloading = dlState?.status === 'downloading';
              const dlFailed = dlState?.status === 'error';
              const dlLabel = dlState ? formatDownloadLabel(dlState) : undefined;
              const actionBusy = busy[ep.guid];
              return (
                <div key={ep.guid} className="pprev-ep">
                  <div className="pprev-ep-main">
                    <div className="pprev-ep-t">{ep.title}</div>
                    {ep.excerpt && <p className="pprev-ep-ex">{ep.excerpt}</p>}
                    <div className="pprev-ep-meta">
                      {ep.published_at && <span>{fmtAgo(ep.published_at)}</span>}
                      {ep.duration_ms && <Badge icon={<Clock size={11} />}>{fmtClock(ep.duration_ms)}</Badge>}
                      {downloading ? (
                        <Badge tone="accent" icon={<LoaderCircle size={11} className="ttsspin" />}>{dlLabel}</Badge>
                      ) : dlFailed ? (
                        <Badge tone="danger" icon={<AlertCircle size={11} />} title={dlState.error}>{tl('下载失败')}</Badge>
                      ) : downloaded ? (
                        <Badge tone="ok" icon={<CheckCircle2 size={11} />}>{tl('已下载')}</Badge>
                      ) : (
                        <Badge tone="outline">{tl('未下载')}</Badge>
                      )}
                      {ep.has_transcript && <Badge tone="ok" icon={<Captions size={11} />}>{tl('官方字幕')}</Badge>}
                      {ep.est_level && <Badge>{ep.est_level}</Badge>}
                    </div>
                    {downloading && (
                      <div className="ep-dl-prog" role="progressbar" aria-valuenow={dlState.pct ?? 0} aria-valuemin={0} aria-valuemax={100}>
                        <div className={`ep-notr-bar${dlState.pct === undefined ? ' indet' : ''}`} style={dlState.pct !== undefined ? { width: `${Math.max(4, dlState.pct)}%` } : undefined} />
                      </div>
                    )}
                  </div>
                  <div className="pprev-ep-acts">
                    {actionBusy ? (
                      <span className="lbl ep-dl-stat"><LoaderCircle size={13} className="ttsspin" />{actionBusy}</span>
                    ) : (
                      <>
                        {downloading ? (
                          <button className="btn sm soft ep-dl-btn" disabled>
                            <LoaderCircle size={13} className="ttsspin" />{dlLabel}
                          </button>
                        ) : downloaded && docId ? (
                          <button className="btn sm soft" onClick={() => { onClose(); nav(`/read/${docId}`); }}>
                            <Headphones size={13} />{tl('听读')}
                          </button>
                        ) : dlFailed ? (
                          <button className="btn sm soft ep-dl-err" title={dlState.error} onClick={() => void downloadEpisode(ep)}>
                            <RotateCw size={13} />{tl('重试下载')}
                          </button>
                        ) : (
                          <button className="btn sm soft" onClick={() => void downloadEpisode(ep)}>
                            <Download size={13} />{tl('下载')}
                          </button>
                        )}
                        <button
                          className={`ibtn ep-fav${ep.is_favorite ? ' on' : ''}`}
                          title={ep.is_favorite ? tl('取消收藏') : tl('收藏节目')}
                          aria-label={ep.is_favorite ? tl('取消收藏') : tl('收藏节目')}
                          aria-pressed={!!ep.is_favorite}
                          onClick={() => void toggleFavoriteEpisode(ep)}
                        >
                          <Star size={14} fill={ep.is_favorite ? 'currentColor' : 'none'} />
                        </button>
                        {!ep.in_library && (
                          <button className="ibtn" title={tl('加入书架')} onClick={() => void shelveEpisode(ep)}>
                            <BookmarkPlus size={14} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}

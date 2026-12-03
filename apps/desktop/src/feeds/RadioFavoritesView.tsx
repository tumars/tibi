import type { DocumentSummary } from '@tibi/core';
import { AlertCircle, BookmarkCheck, BookmarkPlus, CheckCircle2, Clock, Download, ExternalLink, Headphones, LoaderCircle, RotateCw, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { CoverArt } from '../components/CoverArt';
import { Empty } from '../components/Empty';
import { ObjectMenuButton, useObjectMenu } from '../components/ObjectMenu';
import { Badge } from '../components/ui';
import { openSource } from '../lib/contextActions';
import { tl } from '../lib/i18n';
import { fmtClock } from '../lib/mediaSrc';
import { fmtAgo, fmtMinutes, fmtPct } from '../lib/util';
import { errorInfo, rpc } from '../rpc';
import { useAudio } from '../store/audio';
import { formatDownloadLabel, useMediaDownloads } from '../store/mediaDownloads';
import { toast } from '../store/ui';

type FavFilter = 'all' | 'downloaded' | 'undownloaded';
type FavSort = 'added' | 'opened' | 'minutes';

/**
 * 电台「已收藏」单集列表：
 * - 汇总全部收藏单集（含已订阅源、预览收藏、已退订源与本地导入音频）
 * - 已收藏单集长期保留，其本地音频受保护不参与自动 LRU 清理
 * - 未下载的单集显示「下载」按钮，下载后显示「听读 / 继续听读」
 */
export function RadioFavoritesView({ onBrowseAll }: { onBrowseAll: () => void }) {
  const nav = useNavigate();
  const [docs, setDocs] = useState<DocumentSummary[]>();
  const [loadErr, setLoadErr] = useState<string>();
  const [subFilter, setSubFilter] = useState<FavFilter>('all');
  const [sort, setSort] = useState<FavSort>('added');
  const dlByDoc = useMediaDownloads(s => s.byDoc);
  const completedDocs = useMediaDownloads(s => s.completedDocs);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoadErr(undefined);
    try {
      const r = await rpc.call('documents.list', { kind: 'episode', favorite: true, shelf: 'all', sort, limit: 200 });
      if (seq !== loadSeq.current) return;
      setDocs(r.items);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setLoadErr(errorInfo(e).message);
      setDocs([]);
    }
  }, [sort]);

  useEffect(() => {
    void load();
    return rpc.on('data.changed', d => {
      if (d.table === 'documents') void load();
    });
  }, [load]);

  const downloadDoc = async (d: DocumentSummary) => {
    const dlStore = useMediaDownloads.getState();
    if (dlStore.byDoc[d.id]?.status === 'downloading' || !d.episode?.media_url) return;
    try {
      const r = await dlStore.downloadDoc(d.id);
      if (r.media_path) {
        setDocs(cur => cur?.map(x => (x.id === d.id && x.episode ? { ...x, episode: { ...x.episode, media_path: r.media_path } } : x)));
      }
      toast(tl('已下载：{title}', { title: d.title }));
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const unfavorite = async (d: DocumentSummary) => {
    try {
      const r = await rpc.call('documents.update', { id: d.id, patch: { is_favorite: false } });
      setDocs(cur => cur?.filter(x => x.id !== d.id));
      toast(
        tl('已取消收藏'),
        r.undo ? { action: { label: tl('撤销'), run: () => void rpc.call('system.undo', { undo_id: r.undo!.undo_id }).then(() => void load(), e => toast(errorInfo(e).message, { kind: 'err' })) } } : undefined,
      );
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const shelve = async (d: DocumentSummary) => {
    try {
      await rpc.call('documents.update', { id: d.id, patch: { shelved: true } });
      setDocs(cur => cur?.map(x => (x.id === d.id ? { ...x, shelved: true } : x)));
      toast(tl('已放进书架：{title}', { title: d.title }));
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const removeMedia = async (d: DocumentSummary) => {
    try {
      await rpc.call('documents.removeMedia', { id: d.id });
      useMediaDownloads.getState().markRemoved(d.id);
      if (useAudio.getState().docId === d.id) useAudio.getState().close();
      setDocs(cur => cur?.map(x => (x.id === d.id && x.episode ? { ...x, episode: { ...x.episode, media_path: undefined } } : x)));
      toast(tl('已删除本地音频'));
    } catch (e) {
      toast(errorInfo(e).message, { kind: 'err' });
    }
  };

  const shown = useMemo(() => {
    if (!docs) return undefined;
    if (subFilter === 'downloaded') return docs.filter(d => !!(d.episode?.media_path || completedDocs[d.id]));
    if (subFilter === 'undownloaded') return docs.filter(d => !(d.episode?.media_path || completedDocs[d.id]));
    return docs;
  }, [docs, subFilter, completedDocs]);

  const menu = useObjectMenu<DocumentSummary>(d => {
    const dlStore = useMediaDownloads.getState();
    const downloaded = Boolean(d.episode?.media_path || dlStore.completedDocs[d.id]);
    const dlState = dlStore.byDoc[d.id];
    const busy = dlState?.status === 'downloading';
    return [
      downloaded
        ? { label: d.progress > 0 ? tl('继续听读') : tl('开始听读'), run: () => nav(`/read/${d.id}`) }
        : { label: dlState?.status === 'error' ? tl('重试下载') : tl('下载音频'), enabled: !busy && !!d.episode?.media_url, run: () => void downloadDoc(d) },
      ...(!downloaded ? [{ label: tl('查看内容'), run: () => nav(`/read/${d.id}`) }] : []),
      { label: tl('取消收藏'), run: () => void unfavorite(d) },
      { label: d.shelved ? tl('在书架里') : tl('加入书架'), enabled: !d.shelved, run: () => void shelve(d) },
      ...(downloaded && d.episode?.media_url ? [null, { label: tl('删除本地音频'), run: () => void removeMedia(d) }] : []),
      ...(d.source_url ? [null, { label: tl('打开原页'), run: () => void openSource(d.source_url!) }] : []),
    ];
  }, `${subFilter}|${sort}`);

  return (
    <div className="feedlist">
      <div className="epfav-head">
        <div className="epfav-note">
          <Star size={14} className="epfav-ic" fill="currentColor" />
          <span>{tl('已收藏的节目会长期保存，已下载的音频不会随缓存自动清理。')}</span>
        </div>
        <div className="epfav-bar">
          <div className="seg" role="tablist">
            {([['all', tl('全部')], ['downloaded', tl('已下载')], ['undownloaded', tl('未下载')]] as const).map(([v, label]) => (
              <button key={v} role="tab" aria-selected={subFilter === v} className={subFilter === v ? 'on' : ''} onClick={() => setSubFilter(v)}>{label}</button>
            ))}
          </div>
          <select className="input" value={sort} onChange={e => setSort(e.target.value as FavSort)} aria-label={tl('排序')}>
            <option value="added">{tl('最近收藏')}</option>
            <option value="opened">{tl('最近听读')}</option>
            <option value="minutes">{tl('按时长')}</option>
          </select>
        </div>
      </div>

      {shown === undefined ? null : loadErr ? (
        <Empty image="error-generic" title={loadErr} action={<button className="btn" onClick={() => void load()}>{tl('重试')}</button>} />
      ) : shown.length === 0 ? (
        <Empty
          image="empty-library"
          title={subFilter === 'all' ? tl('暂无收藏的电台节目。') : subFilter === 'downloaded' ? tl('暂无已下载的收藏节目。') : tl('全部收藏节目均已下载。')}
          detail={subFilter === 'all' ? tl('点击任意单集上的星标即可收藏，方便日后反复精听。') : undefined}
          action={subFilter === 'all'
            ? <button className="btn pri" onClick={onBrowseAll}>{tl('去看全部电台')}</button>
            : <button className="btn" onClick={() => setSubFilter('all')}>{tl('查看全部')}</button>}
        />
      ) : (
        shown.map(d => {
          const downloaded = Boolean(d.episode?.media_path || completedDocs[d.id]);
          const dlState = dlByDoc[d.id];
          const downloading = dlState?.status === 'downloading';
          const dlFailed = dlState?.status === 'error';
          const dlLabel = dlState ? formatDownloadLabel(dlState) : undefined;
          return (
            <article key={d.id} className="feeditem epitem" onContextMenu={e => menu.open(d, e)}>
              <div className="ep-row">
                <div
                  className="ep-art"
                  title={downloading ? dlLabel : downloaded ? tl('点击开始听读') : tl('点击下载音频')}
                  onClick={() => { if (downloading) return; if (downloaded) nav(`/read/${d.id}`); else void downloadDoc(d); }}
                >
                  <CoverArt src={d.cover_path} size={22} lazy />
                </div>
                <div className="ep-body">
                  <div className="fi-h">
                    <a className="fi-t" href={`#/read/${d.id}`} onClick={e => { e.preventDefault(); nav(`/read/${d.id}`); }}>{d.title}</a>
                    <span className="fi-src">{d.source}{d.opened_at ? ` · ${fmtAgo(d.opened_at)}` : d.added_at ? ` · ${fmtAgo(d.added_at)}` : ''}</span>
                    <ObjectMenuButton onClick={e => menu.open(d, e)} />
                  </div>
                  {d.excerpt && <p className="fi-ex">{d.excerpt}</p>}
                  <div className="fi-f">
                    <span className="fi-meta">
                      <Badge icon={<Clock size={11} />}>{d.episode?.duration_ms ? fmtClock(d.episode.duration_ms) : fmtMinutes(d.minutes)}</Badge>
                      {downloading ? (
                        <Badge tone="accent" icon={<LoaderCircle size={11} className="ttsspin" />}>{dlLabel}</Badge>
                      ) : dlFailed ? (
                        <Badge tone="danger" icon={<AlertCircle size={11} />} title={dlState.error}>{tl('下载失败')}</Badge>
                      ) : downloaded ? (
                        <Badge tone="ok" icon={<CheckCircle2 size={11} />}>{tl('已下载')}</Badge>
                      ) : (
                        <Badge tone="outline">{tl('未下载')}</Badge>
                      )}
                      {d.level && <Badge>{d.level}</Badge>}
                      {d.progress >= 1 ? <Badge tone="ok">{tl('已听完')}</Badge> : d.progress > 0 ? <span>{tl('听到 {v0}', { v0: fmtPct(d.progress) })}</span> : null}
                    </span>
                    <span className="sp" />
                    {downloading ? (
                      <button className="btn sm soft ep-dl-btn" disabled>
                        <LoaderCircle size={13} className="ttsspin" />{dlLabel}
                      </button>
                    ) : downloaded ? (
                      <button className="btn sm soft" onClick={() => nav(`/read/${d.id}`)}>
                        <Headphones size={13} />{d.progress > 0 ? tl('继续听读') : tl('听读')}
                      </button>
                    ) : dlFailed ? (
                      <button className="btn sm soft ep-dl-err" title={dlState.error} disabled={!d.episode?.media_url} onClick={() => void downloadDoc(d)}>
                        <RotateCw size={13} />{tl('重试下载')}
                      </button>
                    ) : (
                      <button className="btn sm soft" disabled={!d.episode?.media_url} onClick={() => void downloadDoc(d)}>
                        <Download size={13} />{tl('下载')}
                      </button>
                    )}
                    <button className="ibtn ep-fav on" title={tl('取消收藏')} aria-label={tl('取消收藏')} aria-pressed onClick={() => void unfavorite(d)}>
                      <Star size={15} fill="currentColor" />
                    </button>
                    {d.shelved ? (
                      <Badge tone="accent" icon={<BookmarkCheck size={11} />}>{tl('已入书架')}</Badge>
                    ) : (
                      <button className="btn sm" onClick={() => void shelve(d)}>
                        <BookmarkPlus size={14} />{tl('加入书架')}
                      </button>
                    )}
                    {downloaded && d.episode?.media_url && (
                      <button className="ibtn" title={tl('删除本地音频')} aria-label={tl('删除本地音频')} onClick={() => void removeMedia(d)}><Trash2 size={14} /></button>
                    )}
                    {d.source_url && (
                      <button className="ibtn" title={tl('打开原页')} onClick={() => void openSource(d.source_url!)}><ExternalLink /></button>
                    )}
                  </div>
                  {downloading && (
                    <div className="ep-dl-prog" role="progressbar" aria-valuenow={dlState.pct ?? 0} aria-valuemin={0} aria-valuemax={100}>
                      <div className={`ep-notr-bar${dlState.pct === undefined ? ' indet' : ''}`} style={dlState.pct !== undefined ? { width: `${Math.max(4, dlState.pct)}%` } : undefined} />
                    </div>
                  )}
                </div>
              </div>
            </article>
          );
        })
      )}
      {menu.menu}
    </div>
  );
}

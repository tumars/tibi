import type { DocumentSummary, Kind } from '@tibi/core';
import { CheckCircle2, Download, LayoutGrid, List, LoaderCircle, Plus, RotateCw, Star, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { Empty } from '../components/Empty';
import { Modal } from '../components/Modal';
import { Pager } from '../components/Pager';
import { Samples } from '../components/Samples';
import { Top } from '../components/Shell';
import { GenreBadge } from '../components/TibiIcons';
import { ObjectMenuButton, useObjectMenu } from '../components/ObjectMenu';
import { Badge } from '../components/ui';
import { copyText, openSource } from '../lib/contextActions';
import { useTagEditor } from '../lib/useTagEditor';
import { docSource, fmtAgo, fmtMinutes, fmtPct, GENRE_NAMES } from '../lib/util';
import { errorInfo, rpc } from '../rpc';
import { useAudio } from '../store/audio';
import { formatDownloadLabel, useMediaDownloads } from '../store/mediaDownloads';
import { toast } from '../store/ui';
import { tl } from '../lib/i18n';

function TagModal({ d, onClose }: { d: DocumentSummary; onClose: () => void }) {
  const ed = useTagEditor(d, onClose);
  return (
    <Modal open onOpenChange={o => { if (!o) onClose(); }} title={tl('编辑标签')}
      actions={<><button className="btn" onClick={onClose}>{tl('取消')}</button><button className="btn pri" disabled={ed.busy} onClick={() => void ed.save()}>{tl('保存')}</button></>}>
      <p className="tagdoc">{d.title}</p>
      <div className="tagbox">
        {ed.tags.map(t => <span key={t} className="tagc">{t}<button aria-label={tl('去掉标签 {t}', { t })} onClick={() => ed.remove(t)}><X /></button></span>)}
        <input autoFocus value={ed.input} onChange={e => ed.setInput(e.target.value)} onKeyDown={ed.onKeyDown} placeholder={ed.tags.length ? tl('再加一个') : tl('输入标签，按回车添加')} aria-label={tl('添加标签')} />
      </div>
      {ed.suggestions.length > 0 && <div className="tagsug">{ed.suggestions.map(t => <button key={t} className="tagc sys" onClick={() => ed.add(t)}>{t}</button>)}</div>}
    </Modal>
  );
}

export function DocCard({ d, onOpen, onTags, list = false }: { d: DocumentSummary; onOpen: () => void; onTags?: () => void; list?: boolean }) {
  const isEpisode = d.kind === 'episode';
  const dlState = useMediaDownloads(s => (isEpisode ? s.byDoc[d.id] : undefined));
  const completedPath = useMediaDownloads(s => (isEpisode ? s.completedDocs[d.id] : undefined));
  const downloaded = isEpisode && Boolean(d.episode?.media_path || completedPath);
  const canDownload = isEpisode && !!d.episode?.media_url;
  const downloading = dlState?.status === 'downloading';
  const dlFailed = dlState?.status === 'error';
  const dlLabel = dlState ? formatDownloadLabel(dlState) : undefined;

  const downloadEpisode = async (doc: DocumentSummary) => {
    if (!doc.episode?.media_url || useMediaDownloads.getState().byDoc[doc.id]?.status === 'downloading') return;
    try {
      await useMediaDownloads.getState().downloadDoc(doc.id);
      toast(tl('已下载：{title}', { title: doc.title }));
    } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };
  const toggleFav = async (doc: DocumentSummary) => {
    const next = !doc.is_favorite;
    try {
      await rpc.call('documents.update', { id: doc.id, patch: { is_favorite: next } });
      toast(next ? (doc.kind === 'episode' ? tl('已收藏节目，本地音频将长期保留') : tl('已收藏')) : tl('已取消收藏'));
    } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };
  const removeMedia = async (doc: DocumentSummary) => {
    try {
      await rpc.call('documents.removeMedia', { id: doc.id });
      useMediaDownloads.getState().markRemoved(doc.id);
      if (useAudio.getState().docId === doc.id) useAudio.getState().close();
      toast(tl('已删除本地音频'));
    } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };
  const menu = useObjectMenu<DocumentSummary>(doc => [
    { label: doc.progress > 0 && doc.progress < 1 ? (doc.kind === 'episode' ? tl('继续听读') : tl('继续阅读')) : tl('打开'), run: onOpen },
    ...(doc.kind === 'episode' && doc.episode?.media_url && !downloaded ? [{ label: dlFailed ? tl('重试下载') : tl('下载音频'), enabled: !downloading, run: () => void downloadEpisode(doc) }] : []),
    { label: doc.is_favorite ? tl('取消收藏') : tl('收藏'), run: () => void toggleFav(doc) },
    ...(onTags ? [{ label: tl('编辑标签'), run: onTags }] : []),
    ...(doc.kind === 'episode' && downloaded && doc.episode?.media_url ? [{ label: tl('删除本地音频'), run: () => void removeMedia(doc) }] : []),
    ...(doc.source_url ? [null, { label: tl('打开原文'), run: () => void openSource(doc.source_url!) }, { label: tl('复制原文链接'), run: () => void copyText(doc.source_url!) }] : []),
  ], d);

  const episodeDlControl = isEpisode ? (
    downloading ? (
      <Badge tone="accent" icon={<LoaderCircle size={11} className="ttsspin" />}>{dlLabel}</Badge>
    ) : dlFailed ? (
      <button className="btn xs soft ep-dl-err" title={dlState.error} onClick={e => { e.stopPropagation(); void downloadEpisode(d); }}>
        <RotateCw size={11} />{tl('重试下载')}
      </button>
    ) : downloaded ? (
      <Badge tone="ok" icon={<CheckCircle2 size={11} />}>{tl('已下载')}</Badge>
    ) : canDownload ? (
      <button className="btn xs soft" onClick={e => { e.stopPropagation(); void downloadEpisode(d); }}>
        <Download size={11} />{tl('下载')}
      </button>
    ) : null
  ) : null;

  return (
    <div className={list ? 'row object-row' : 'doc'} onClick={e => { if (!e.ctrlKey) onOpen(); }} role="button" aria-label={d.title} tabIndex={0}
      onContextMenu={e => menu.open(d, e)} onKeyDown={e => {
        menu.onKeyDown(d, e);
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); }
      }}>
      <ObjectMenuButton className="doctag" onClick={e => menu.open(d, e)} />
      {list ? <>
        <span className="t">{d.is_favorite && <Star size={12} className="doc-fav" fill="currentColor" />}{d.title}{episodeDlControl && <span className="doc-dl-inline">{episodeDlControl}</span>}</span>
        <span className="lbl">{GENRE_NAMES[d.genre] ?? d.genre}{d.tags.length ? ` · ${d.tags.join(' ')}` : ''}</span>
        <span className="lbl">{fmtMinutes(d.minutes)}</span>
        <span className="lv" style={{ fontSize: 12.5 }}>{d.level ?? '—'}</span>
        <span className="lbl">{d.progress >= 1 ? (isEpisode ? tl('听完了') : tl('读完了')) : fmtAgo(d.opened_at)}</span>
      </> : <>
      <div className="m"><GenreBadge genre={d.genre} book={d.kind === 'book'} label={`${d.kind === 'book' ? tl('书 · ') : d.kind === 'episode' ? tl('电台 · ') : ''}${GENRE_NAMES[d.genre] ?? d.genre}`} />{d.is_favorite && <Star size={12} className="doc-fav" fill="currentColor" aria-label={tl('已收藏')} />}<span>{d.progress >= 1 ? (d.kind === 'episode' ? tl('听完了') : tl('读完了')) : d.progress > 0 ? (d.kind === 'episode' ? tl('听到 {v0}', { v0: fmtPct(d.progress) }) : tl('读到 {v0}', { v0: fmtPct(d.progress) })) : fmtMinutes(d.minutes)}</span>{docSource(d) && <><span>·</span><span className="src" title={docSource(d)}>{docSource(d)}</span></>}</div>
      <div className="t">{d.title}</div>
      {d.excerpt && <div className="ex">{d.excerpt}</div>}
      <div className="f">
        {episodeDlControl}
        {d.level && <span className="lv" title={tl('按词频估的文本级别')}>{tl('难度约 {level}', { level: d.level })}</span>}
        {d.tags.slice(0, 2).map(t => <span key={t} className="tagc">{t}</span>)}
        {d.tags.length > 2 && <span className="tagc sys" title={d.tags.slice(2).join(' ')}>+{d.tags.length - 2}</span>}
      </div>
      {downloading && (
        <div className="ep-dl-prog doc-dl-prog" role="progressbar" aria-valuenow={dlState.pct ?? 0} aria-valuemin={0} aria-valuemax={100}>
          <div className={`ep-notr-bar${dlState.pct === undefined ? ' indet' : ''}`} style={dlState.pct !== undefined ? { width: `${Math.max(4, dlState.pct)}%` } : undefined} />
        </div>
      )}
      {!downloading && d.progress > 0 && d.progress < 1 && <div className="doc-prog" aria-hidden="true"><i style={{ width: fmtPct(d.progress) }} /></div>}
      </>}
      {menu.menu}
    </div>
  );
}

const PAGE = 48;   // 网格两三四列都能排满

export function Library() {
  const nav = useNavigate();
  const [kind, setKind] = useState<Kind | 'all'>('all');
  const [favOnly, setFavOnly] = useState(false);
  const [tag, setTag] = useState<string>();
  const [sort, setSort] = useState<'fit' | 'opened' | 'added' | 'progress' | 'minutes'>('opened');
  const [grid, setGrid] = useState(true);
  const [items, setItems] = useState<DocumentSummary[]>();
  const [q, setQ] = useState('');
  const [dq, setDq] = useState('');
  const [editing, setEditing] = useState<DocumentSummary>();
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [facets, setFacets] = useState<DocumentSummary[]>([]);   // 只按筛选词，给类型计数和标签用，不跟着翻页变
  const scroller = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const facetsSeq = useRef(0);

  useEffect(() => {
    if (!q) { setDq(''); return; }
    const t = setTimeout(() => setDq(q), 200);
    return () => clearTimeout(t);
  }, [q]);

  // 换筛选回到第一页
  const filt = <T,>(set: (v: T) => void, v: T) => { set(v); setPage(0); };
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const r = await rpc.call('documents.list', { kind: kind === 'all' ? undefined : kind, favorite: favOnly ? true : undefined, tags: tag ? [tag] : undefined, sort, q: dq || undefined, cursor: page ? String(page * PAGE) : undefined, limit: PAGE });
      if (seq !== loadSeq.current) return;
      // 最后一页删空了就往前翻
      if (r.items.length === 0 && page > 0) { setPage(Math.max(0, Math.ceil(r.total / PAGE) - 1)); return; }
      setItems(r.items); setTotal(r.total);
    } catch { if (seq === loadSeq.current) { setItems([]); setTotal(0); } }
  }, [kind, favOnly, tag, sort, dq, page]);
  const loadFacets = useCallback(() => {
    const seq = ++facetsSeq.current;
    return rpc.call('documents.list', { q: dq || undefined, limit: 500 }).then(
      r => { if (seq === facetsSeq.current) setFacets(r.items); },
      () => { if (seq === facetsSeq.current) setFacets([]); },
    );
  }, [dq]);
  useEffect(() => { void load(); return rpc.on('data.changed', d => { if (d.table === 'documents') void load(); }); }, [load]);
  useEffect(() => { void loadFacets(); return rpc.on('data.changed', d => { if (d.table === 'documents') void loadFacets(); }); }, [loadFacets]);
  const turn = (p: number) => { setPage(p); scroller.current?.scrollTo({ top: 0 }); };

  const tags = [...new Set(facets.filter(d => kind === 'all' || d.kind === kind).flatMap(d => d.tags))];
  const counts = { article: facets.filter(d => d.kind === 'article').length, book: facets.filter(d => d.kind === 'book').length, episode: facets.filter(d => d.kind === 'episode').length };
  const favCount = facets.filter(d => d.is_favorite && (kind === 'all' || d.kind === kind)).length;

  return (
    <>
      <Top crumbs={[{ label: tl('书架') }]} right={<>
        <input className="input" placeholder={tl('筛选')} value={q} onChange={e => filt(setQ, e.target.value)} style={{ width: 180 }} />
        <select className="input" value={sort} onChange={e => filt(setSort, e.target.value as typeof sort)} aria-label={tl('排序')}>
          <option value="fit">{tl('在读的在前')}</option><option value="opened">{tl('最近打开')}</option><option value="added">{tl('最近导入')}</option><option value="progress">{tl('按进度')}</option><option value="minutes">{tl('按时长')}</option>
        </select>
        <button className="ibtn" title={grid ? tl('列表') : tl('网格')} onClick={() => setGrid(!grid)}>{grid ? <List /> : <LayoutGrid />}</button>
        <button className="btn sm" title={tl('到首页粘贴网址、英文或添加文件')} onClick={() => nav('/?compose=1')}><Plus />{tl('导入')}</button>
      </>} />
      <div className="scroll" ref={scroller}><div className="page">
        <div className="filter-bar">
          <div className="seg">
            {([['all', tl('全部')], ['article', tl('文章 {article}', { article: counts.article })], ['book', tl('书 {book}', { book: counts.book })], ['episode', tl('电台 {episode}', { episode: counts.episode })]] as const).map(([k, l]) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => filt(setKind, k)}>{l}</button>)}
          </div>
          {(favCount > 0 || favOnly) && (
            <button className={`chip${favOnly ? ' on' : ''}`} onClick={() => filt(setFavOnly, !favOnly)}>
              <Star size={12} fill={favOnly ? 'currentColor' : 'none'} />{tl('已收藏')}
            </button>
          )}
          {tags.map(t => <button key={t} className={`chip${tag === t ? ' on' : ''}`} onClick={() => filt(setTag, tag === t ? undefined : t)}>{t}</button>)}
          {(tag || favOnly) && <button className="linkbtn" onClick={() => { filt(setTag, undefined); setFavOnly(false); }}>{tl('清除')}</button>}
        </div>
        {items === undefined ? null : items.length === 0 ? (
          q || tag || favOnly || kind !== 'all'
            ? <Empty title={tl('没有符合筛选条件的内容。')} action={<button className="btn" onClick={() => { setQ(''); setTag(undefined); setFavOnly(false); setKind('all'); setPage(0); }}>{tl('清除筛选')}</button>} />
            : <Empty image="empty-library" title={tl('书架暂无内容，导入文章或选择下方示例开始阅读。')} action={<Samples />} />
        ) : grid ? <div className="docs spaced">{items.map(d => <DocCard key={d.id} d={d} onOpen={() => nav(`/read/${d.id}`)} onTags={() => setEditing(d)} />)}</div>
          : <div className="doclist spaced">
            <div className="row h"><span>{tl('标题')}</span><span>{tl('类型 · 标签')}</span><span>{tl('时长')}</span><span>{tl('级别')}</span><span>{tl('最近打开')}</span></div>
            {items.map(d => <DocCard key={d.id} list d={d} onOpen={() => nav(`/read/${d.id}`)} onTags={() => setEditing(d)} />)}
          </div>}
        {items && <Pager page={page} size={PAGE} total={total} onPage={turn} />}
      </div></div>
      {editing && <TagModal key={editing.id} d={editing} onClose={() => setEditing(undefined)} />}
    </>
  );
}

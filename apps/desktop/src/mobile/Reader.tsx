import type { Document, SectionContent, Sentence, Status } from '@tibi/core';
import { AudioLines, ChevronLeft, CircleCheck, Eye, Info, Languages, LoaderCircle, Pause, Sparkles, Star, Type, Volume2 } from 'lucide-react';
import { current as currentTts, kokoroDownloaded, type Engine } from '../lib/tts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { trackUsage } from '../lib/analytics';
import { tl } from '../lib/i18n';
import { fmtMinutes, GENRE_NAMES, STATUS_NAMES, throttle, isImeKey } from '../lib/util';
import { DocSource } from '../components/DocSource';
import { SpeakButtons, useTtsStatus } from '../components/Speak';
import { ChapterNav } from '../reader/ChapterNav';
import { SectionView } from '../reader/Section';
import { TranslationStatus } from '../reader/TranslationStatus';
import { useTranslation } from '../reader/useTranslation';
import { useReaderUsage } from '../reader/useReaderUsage';
import { useAloud } from '../reader/useAloud';
import { errorInfo, rpc, type Result } from '../rpc';
import { useCore } from '../store/core';
import { toast, useSepiaPaper, useUi } from '../store/ui';
import { Empty, Sheet, Thread } from './ui';
import { ModelPanel } from './Me';

const NO_SENTENCES: Sentence[] = [];

/**
 * 阅读器（00 §3.13 J4）：全屏；向下滚动收起顶栏和工具栏，向上滚动再出现。工具栏：译文、释义、朗读、护眼、Tibi。
 * 词卡是底部面板（J5）：点开生词即进"见过"并建卡（R5）。
 */
export function MReader({ onImmersive }: { onImmersive: (on: boolean) => void }) {
  const { id } = useParams(); const nav = useNavigate();
  const [doc, setDoc] = useState<Document & { sections: { id: string; idx: number; title?: string; progress: number }[] }>();
  const [secId, setSecId] = useState<string>();
  const [content, setContent] = useState<SectionContent>();
  const { translating, generate: generateTranslation } = useTranslation(content, setContent);
  const modelOk = useCore(st => !!st.status?.models.ok);
  const [err, setErr] = useState<string>();
  useReaderUsage(id, !!doc && doc.id === id && content?.document_id === id && !err);
  const [tr, setTr] = useState(false); const [gloss, setGloss] = useState(false);
  const [card, setCard] = useState<{ word: string; sentence: Sentence; s: number }>();
  const [tibi, setTibi] = useState<{ key: string; text: string } | 'open'>();
  const [legend, setLegend] = useState(false);
  const [model, setModel] = useState(false);
  const [overrides, setOverrides] = useState(new Map<string, Status>());
  // 全文朗读：系统朗读和 AI 朗读两个按钮，共用暂停、继续和读到哪一句；换引擎时没在读就直接开始读
  const [aloudEngine, setAloudEngine] = useState<Engine>(() => currentTts().engine);
  const aloud = useAloud(content?.sentences ?? NO_SENTENCES, { engine: aloudEngine, onError: e => toast(tl('AI 朗读用不了：{v0}。可以先用系统朗读', { v0: errorInfo(e).message || tl('模型没下载好') }), { kind: 'err' }) });
  const ttsStatus = useTtsStatus();
  const startAfterSwitch = useRef(false);
  useEffect(() => { if (startAfterSwitch.current) { startAfterSwitch.current = false; aloud.toggle(); } /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [aloudEngine]);
  const aloudWith = (e: Engine) => {
    if (e === aloudEngine) { aloud.toggle(); return; }
    if (e === 'kokoro' && !kokoroDownloaded()) toast(tl('第一次用 AI 朗读要下载约 92 MB，稍等'));
    if (!aloud.playing) { if (aloud.paused) aloud.halt(); startAfterSwitch.current = true; }
    setAloudEngine(e);
  };
  const [conv, setConv] = useState<string>();
  const sepia = useSepiaPaper(); const setSepia = useUi(s => s.setSepia);
  const scroll = useRef<HTMLDivElement>(null); const lastY = useRef(0); const restored = useRef(false);

  useEffect(() => {
    rpc.call('documents.get', { id: id! }).then(d => { setDoc(d as never); setSecId((d as { last_section_id?: string }).last_section_id ?? d.sections.find(s => s.progress < 1)?.id ?? d.sections[0]?.id); }, e => setErr(errorInfo(e).message));
    rpc.call('chat.open', { document_id: id! }).then(c => setConv(c.id), () => undefined);
  }, [id]);
  useEffect(() => {
    if (!secId) return; restored.current = false; let alive = true;
    let refresh = 0;
    const get = () => {
      const version = ++refresh;
      return rpc.call('sections.get', { id: secId, with: ['translations'] }).then(c => { if (alive && version === refresh) setContent(c); }, e => { if (alive && version === refresh) setErr(errorInfo(e).message); });
    };
    void get();
    // 刚导入、还在分词标注时就打开：句子还没有 tokens（词点不了）；标注做完文章会变（data.changed documents），再取一次
    // 标了词也再取：刚标的词加载时还没有记录，不带行间释义
    let termsTimer: ReturnType<typeof setTimeout> | undefined;
    const off = rpc.on('data.changed', d => {
      if ((d.table === 'documents' && d.ids?.includes(id!)) || (d.table === 'sentences' && d.ids?.includes(secId))) void get();
      else if (d.table === 'terms') {
        if (termsTimer) clearTimeout(termsTimer);
        termsTimer = setTimeout(() => { termsTimer = undefined; void get(); }, 200);
      }
    });
    return () => { alive = false; if (termsTimer) clearTimeout(termsTimer); off(); };
  }, [secId, id]);
  // 回到上次位置（R16）
  useEffect(() => {
    if (!content || !doc || restored.current) return;
    const sec = doc.sections.find(s => s.id === content.id); const el = scroll.current;
    let alive = true;
    // 与桌面一致，字体加载后的换行才是恢复阅读位置的依据。
    void document.fonts.ready.then(() => requestAnimationFrame(() => {
      if (!alive) return;
      restored.current = true;
      if (el && sec && sec.progress > 0.02 && sec.progress < 1) el.scrollTop = (el.scrollHeight - el.clientHeight) * sec.progress;
    }));
    return () => { alive = false; };
  }, [content, doc]);

  const save = useMemo(() => throttle((sid: string, p: number, sentence_id: string) => { void rpc.call('sections.progress', { id: sid, sentence_id, progress: p }).catch(() => undefined); }, 1500), []);
  useEffect(() => {
    const flush = () => save.flush();
    addEventListener('pagehide', flush);
    return () => { removeEventListener('pagehide', flush); flush(); save.cancel(); };
  }, [secId, save]);
  const onScroll = useCallback(() => {
    const el = scroll.current; if (!el || !content) return;
    const y = el.scrollTop; onImmersive(y > lastY.current + 4 && y > 80 ? true : y < lastY.current - 4 ? false : (document.querySelector('.phone.imm') !== null)); lastY.current = y;
    const p = el.scrollHeight <= el.clientHeight ? 1 : y / (el.scrollHeight - el.clientHeight);
    const bar = document.querySelector<HTMLElement>('.rdprog i'); if (bar) bar.style.width = `${Math.round(p * 100)}%`;
    const top = el.getBoundingClientRect().top + 60; let sid = content.sentences[0]?.id;
    for (const s of el.querySelectorAll<HTMLElement>('[data-sid]')) { if (s.getBoundingClientRect().bottom >= top) { sid = s.dataset.sid; break; } }
    if (sid) save(content.id, Math.min(1, Math.max(0, p)), sid);
  }, [content, save, onImmersive]);

  const onWord = useCallback((_ev: React.MouseEvent<HTMLSpanElement>, word: string, _lemma: string, sentence: Sentence, s: number) => setCard({ word, sentence, s }), []);
  const toggleTr = () => {
    if (!content) return;
    const on = !tr;
    if (!on || translating || content.sentences.every(s => s.translation)) { setTr(on); return; }
    if (!modelOk) { toast(tl('要连接模型才能生成译文'), { action: { label: tl('去连接'), run: () => setModel(true) } }); return; }
    setTr(true);
    void generateTranslation();
  };
  // 换一章从头读（翻译好了重取同一章不算）
  useEffect(() => { aloud.halt(); aloud.setIdx(0); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [content?.id]);
  const finish = async () => {
    if (!content) return;
    try {
      await rpc.call('sections.finish', { id: content.id });
      // 留在这一页，底部换成“已读完”
      setDoc(d => d && { ...d, sections: d.sections.map(s => s.id === content.id ? { ...s, progress: 1, finished_at: s.finished_at ?? Date.now() } : s) });
    } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };

  if (err) return <div className="screen"><div className="topgap" /><Empty image="error-generic" title={tl('打不开这篇文章')} text={err} action={<button className="btn sm" onClick={() => nav('/library')}>{tl('回到书架')}</button>} /></div>;
  const sec = doc?.sections.find(s => s.id === secId);
  const next = sec && doc?.sections.find(s => s.idx === sec.idx + 1);
  return <>
    <div className="top rdtop"><button className="ib" aria-label={tl('返回')} onClick={() => nav(-1)}><ChevronLeft size={22} /></button><span className="sp" />
      <button className="ib" aria-label={tl('标注说明')} onClick={() => setLegend(true)}><Info size={19} /></button></div>
    <div className="rdprog"><i style={{ width: 0 }} /></div>
    <div className={`screen${gloss ? ' gl' : ''}`} id="s-read" ref={scroll} onScroll={onScroll}>
      {tr && <TranslationStatus state={content?.translation} onRetry={() => void generateTranslation()} />}
      {doc && content && <>
        <header className="rd rdhead">
          <div className="meta"><span>{GENRE_NAMES[doc.genre] ?? doc.genre} · {fmtMinutes(doc.minutes)}{doc.level ? ` · ${tl('难度约 {level}', { level: doc.level })}` : ''}</span>
            <DocSource d={doc} />
            {doc.sections.length > 1 && <span>{tl('第 {i} / {n} 章', { i: (sec?.idx ?? 0) + 1, n: doc.sections.length })}</span>}</div>
          {(sec?.idx ?? 0) === 0 && <h1>{doc.title}</h1>}
        </header>
        <SectionView content={content} mode="all" gloss={gloss} overrides={overrides} selected={card ? { sentence: card.sentence.id, s: card.s } : undefined} translations={tr} onWord={onWord} />
        <div className="rd rdtail">{sec?.finished_at ? <div className="endc done">
          <h3><CircleCheck size={18} />{next ? tl('这一章读完了') : tl('这篇读完了')}</h3>
          <div className="col">{next
            ? <button className="btn pri" onClick={() => { setSecId(next.id); scroll.current?.scrollTo({ top: 0 }); }}>{tl('下一章')}</button>
            : <button className="btn pri" onClick={() => nav('/library')}>{tl('回到书架')}</button>}</div>
        </div> : <div className="endc">
          <h3>{tl('读完了？')}</h3>
          <div className="col"><button className="btn pri" onClick={() => void finish()}>{tl('读完了')}</button></div>
        </div>}
        <ChapterNav sections={doc.sections} current={sec} onGo={s => { setSecId(s); scroll.current?.scrollTo({ top: 0 }); }} /></div>
        <div style={{ height: 'calc(90px + var(--sab))' }} />
      </>}
    </div>
    <div className="rdbar">
      <button aria-pressed={tr} aria-busy={translating} aria-label={translating ? tl('翻译中…') : tl('译文')} onClick={toggleTr}>{translating ? <LoaderCircle className="translation-spin" /> : <Languages />}{translating ? tl('翻译中…') : tl('译文')}</button>
      <button aria-pressed={gloss} onClick={() => setGloss(g => !g)}><Type />{tl('释义')}</button>
      {(['system', 'kokoro'] as const).map(e => {
        const mine = aloudEngine === e && (aloud.playing || aloud.paused);
        const busy = mine && aloud.playing && e === 'kokoro' && ttsStatus === 'loading';
        if (busy) return <button key={e} aria-pressed onClick={() => aloudWith(e)}><LoaderCircle className="ttsspin" />{tl('生成中')}</button>;
        return <button key={e} aria-pressed={mine} onClick={() => aloudWith(e)}>{mine && aloud.playing ? <Pause /> : e === 'system' ? <Volume2 /> : <AudioLines />}{mine && aloud.playing ? tl('暂停') : mine && aloud.paused ? tl('继续') : e === 'system' ? tl('朗读') : tl('AI 朗读')}</button>;
      })}
      <button aria-pressed={sepia} onClick={() => setSepia(!sepia)}><Eye />{tl('护眼')}</button>
      <button className="tibi" onClick={() => setTibi('open')}><Sparkles />Tibi</button>
    </div>
    <WordSheet card={card} onClose={() => setCard(undefined)} onStatus={(t, s) => setOverrides(m => new Map(m).set(t, s))}
      onAsk={w => { setCard(undefined); setTibi({ key: `${Date.now()}`, text: tl('「{w}」在这句话里是什么意思？用法上要注意什么？', { w }) }); }} />
    <Sheet open={!!tibi} onClose={() => setTibi(undefined)} tall className="chat">
      <h2>{tl('问 Tibi')}</h2>
      <TibiChat conv={conv} pending={typeof tibi === 'object' ? tibi : undefined} context={content && id ? { page: 'reader', document_id: id, section_id: content.id } : undefined} />
    </Sheet>
    <Sheet open={legend} onClose={() => setLegend(false)}>
      <h2>{tl('标注说明')}</h2>
      <div className="lgs">
        <div className="row"><span className="ex"><span className="w s0">word</span></span><span>{tl('生词：你标过的，点开会加入复习')}</span></div>
        <div className="row"><span className="ex"><span className="w s1">word</span></span><span>{tl('学习中：越熟颜色越浅')}</span></div>
        <div className="row"><span className="ex"><span className="w">word</span></span><span>{tl('没标过的词不着色，点开可查词、加入生词本')}</span></div>
      </div>
    </Sheet>
    <Sheet open={model} onClose={() => setModel(false)} tall><ModelPanel onDone={() => setModel(false)} /></Sheet>
  </>;
}

function TibiChat({ conv, pending, context }: { conv?: string; pending?: { key: string; text: string }; context?: Parameters<typeof Thread>[0]['context'] }) {
  const [text, setText] = useState(''); const send = useRef<((t: string) => void) | undefined>(undefined);
  const onAsk = useCallback((s: (t: string) => void) => { send.current = s; }, []);
  return <>
    <div className="msgs"><Thread conversationId={conv} context={context} pending={pending} onAsk={onAsk} /></div>
    <div className="in"><input value={text} onChange={e => setText(e.target.value)} placeholder={tl('继续问 Tibi…')} enterKeyHint="send" onKeyDown={e => { if (e.key === 'Enter' && !isImeKey(e.nativeEvent) && text.trim()) { send.current?.(text); setText(''); } }} />
      <button className="btn sm pri" disabled={!text.trim()} onClick={() => { send.current?.(text); setText(''); }}>{tl('发送')}</button></div>
  </>;
}

/** 词卡面板（J5）：AI 语境释义（与桌面一致：有缓存直接展示，未缓存按需点击触发）、词典、六档熟练度、忽略、问 Tibi */
function WordSheet({ card, onClose, onStatus, onAsk }: { card?: { word: string; sentence: Sentence }; onClose: () => void; onStatus: (text: string, s: Status) => void; onAsk: (w: string) => void }) {
  const [data, setData] = useState<Result<'terms.lookup'>>();
  const [status, setStatus] = useState<Status>();
  const [ctxm, setCtxm] = useState<{ state: 'idle' | 'loading' | 'ok' | 'err'; text?: string }>();
  const modelOk = useCore(s => !!s.status?.models.ok);
  const [detail, setDetail] = useState<Result<'terms.get'>>();
  const lastLookup = useRef<typeof card>(undefined);
  const aliveRef = useRef(true);
  useEffect(() => { setDetail(undefined); const tid = data?.term?.id; if (tid) rpc.call('terms.get', { id: tid }).then(setDetail, () => undefined); }, [data?.term?.id]);
  useEffect(() => {
    if (!card) { lastLookup.current = undefined; aliveRef.current = false; return; }
    let alive = true;
    aliveRef.current = true;
    setData(undefined); setStatus(undefined); setCtxm(undefined);
    rpc.call('terms.lookup', { text: card.word, sentence_id: card.sentence.id }).then(r => {
      if (!alive) return; setData(r); setStatus(r.term?.status);
      if (lastLookup.current !== card && (r.dict || r.term || r.context_meaning)) {
        lastLookup.current = card;
        trackUsage('word_lookup_used', 'reader');
      }
      if (r.term && r.status_change) onStatus(r.term.text, r.status_change.to);
      if (r.context_meaning) setCtxm({ state: 'ok', text: r.context_meaning });
      else if (modelOk && (r.dict || r.term)) setCtxm({ state: 'idle' });
    }, e => toast(errorInfo(e).message, { kind: 'err' }));
    return () => { alive = false; aliveRef.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card, modelOk]);
  const explain = () => {
    if (!card) return;
    setCtxm({ state: 'loading' });
    rpc.call('terms.context_meaning', { text: card.word, sentence_id: card.sentence.id }).then(
      m => { if (aliveRef.current) setCtxm({ state: 'ok', text: m.meaning }); },
      e => { if (aliveRef.current) setCtxm({ state: 'err', text: errorInfo(e).message }); },
    );
  };
  const favorite = async (id: string, fav: boolean) => {
    try { await rpc.call('terms.favoriteContext', { id, favorite: fav }); setDetail(d => d && { ...d, contexts: d.contexts.map(x => x.id === id ? { ...x, is_favorite: fav } : x) }); }
    catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };
  // 没有词条的词（没标过）也能直接标：terms.mark 现建
  const setS = async (s: Status) => {
    if (!card) return;
    try {
      const r = await rpc.call('terms.mark', { text: data?.term?.text ?? card.word, status: s, sentence_id: card.sentence.id });
      setStatus(s); setData(d => d && { ...d, term: r.term }); onStatus(r.term.text, s);
    } catch (e) { toast(errorInfo(e).message, { kind: 'err' }); }
  };
  const head = data?.term?.display ?? data?.dict?.word ?? card?.word ?? '';
  return (
    <Sheet open={!!card} onClose={onClose} className="wc">
      <div className="h"><b>{head}</b>{data?.dict?.phonetic && <span className="ipa">/{data.dict.phonetic}/</span>}<SpeakButtons text={head} size={18} className="say" /></div>
      {data?.card_created && <div className="added">{tl('已加入复习')}<button onClick={() => void setS(97 as Status)}>{tl('其实认识')}</button></div>}
      {ctxm?.state === 'idle' && <button className="ai" onClick={explain}><span className="tag">✦ {tl('在这句里')}</span>{tl('查看语境释义')}</button>}
      {ctxm?.state === 'loading' && <div className="ai"><span className="tag">✦ {tl('在这句里')}</span>{tl('正在看这句话…')}</div>}
      {ctxm?.state === 'ok' && <div className="ai"><span className="tag">✦ {tl('在这句里')}</span>{ctxm.text}</div>}
      {ctxm?.state === 'err' && <div className="ai"><span className="tag">✦ {tl('在这句里')}</span>{ctxm.text}</div>}
      <div className="dict">{data?.term?.meaning || data?.dict?.translation || (data && !data.dict ? tl('词典里没有这个词') : '')}</div>
      <div className="stages">{([0, 1, 2, 3, 4, 5] as Status[]).map(s => <button key={s} data-s={s} className={`${status === s ? 'on' : ''}${status !== undefined && status <= 5 && s <= status ? ' fill' : ''}`} onClick={() => void setS(s)}><i />{STATUS_NAMES[s]}</button>)}</div>
      <div className="row"><button className="btn" onClick={() => void setS(98 as Status)}>{tl('忽略')}</button><button className="btn tint" onClick={() => onAsk(head)}>{tl('问 Tibi')}</button></div>
      <div className="hint">{tl('上拉看遇到过的句子')}</div>
      {/* 上拉全屏后（J5）：遇到过的句子和复习数据 */}
      <div className="more">
        <h4>{tl('遇到过的句子')}</h4>
        {detail?.contexts.length ? [...detail.contexts].sort((a, b) => Number(b.is_favorite) - Number(a.is_favorite)).map(c => <div key={c.id} className="ctx">
          <button className={`fav${c.is_favorite ? ' on' : ''}`} aria-label={c.is_favorite ? tl('取消收藏') : tl('收藏这句')} aria-pressed={c.is_favorite} onClick={() => void favorite(c.id, !c.is_favorite)}><Star size={15} fill={c.is_favorite ? 'currentColor' : 'none'} /></button>
          {c.sentence}<small>{c.document_title ?? ''}</small>
        </div>) : <div className="lbl">{tl('还没有')}</div>}
        {detail?.card && <><h4 style={{ marginTop: 14 }}>{tl('复习')}</h4><div className="lbl">{tl('复习 {reps} 次 · 忘了 {lapses} 次', { reps: detail.card.reps, lapses: detail.card.lapses })}</div></>}
      </div>
    </Sheet>
  );
}

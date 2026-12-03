import type { Document, Sentence } from '@tibi/core';
import { create } from 'zustand';
import { trackUsage } from '../lib/analytics';
import { tl } from '../lib/i18n';
import { resolveImageSrc } from '../lib/imageSrc';
import { resolveMediaSrc } from '../lib/mediaSrc';
import { rpc } from '../rpc';

/**
 * 全局电台音频播放器状态（17 §2.1 & §2.3）：
 * - 单例 HTMLAudioElement：离开听读页切去生词本/词典/复习时播放不中断，底部浮现 MiniPlayer
 * - 逐句时间戳同步、单句循环、A-B 复读、句间停顿、倍速、盲听模糊与揭晓
 * - 点词查词卡自动暂停，关词卡自动回退 0.8s 续播
 * - 节流持久化 documents.playback_ms（每 5s + 暂停/切集/页面卸载）
 */

export interface TimedLine { id: string; text: string; start_ms: number; end_ms: number; speaker?: string }

interface AudioState {
  docId?: string;
  title: string;
  author?: string;
  cover?: string;
  mediaPath?: string;
  mediaUrl?: string;
  src?: string;
  /** 仅本地音频已下载且可读时为 true；未下载不能播放 */
  downloaded: boolean;
  /** 本机音频文件读取报错，需重新下载 */
  localBroken: boolean;
  playing: boolean;
  loading: boolean;
  error?: string;
  currentMs: number;
  durationMs: number;
  rate: number;
  lines: TimedLine[];
  activeSentenceId?: string;
  loopSentenceId?: string;
  abLoop: { aMs?: number; bMs?: number };
  gapSec: number;
  blindMode: boolean;
  revealedIds: string[];

  loadEpisode(doc: Document, sentences?: Sentence[]): void;
  clearLocalBroken(mediaPath?: string): void;
  updateSentences(docId: string, sentences: Sentence[]): void;
  play(): void;
  pause(): void;
  toggle(): void;
  seek(ms: number): void;
  skip(deltaMs: number): void;
  playSentence(sentenceId: string, autoPlay?: boolean): void;
  jumpSentence(delta: -1 | 1): void;
  replaySentence(): void;
  setRate(rate: number): void;
  toggleLoopSentence(): void;
  cycleAbLoop(): void;
  clearAbLoop(): void;
  setGapSec(sec: number): void;
  toggleBlind(): void;
  revealSentence(id: string): void;
  pauseForLookup(): void;
  resumeAfterLookup(): void;
  close(): void;
}

const RATE_KEY = 'tibi-radio-rate';
const readRate = () => {
  try { const n = Number(localStorage.getItem(RATE_KEY)); return n >= 0.5 && n <= 2.5 ? n : 1; } catch { return 1; }
};

let el: HTMLAudioElement | undefined;
let gapTimer: ReturnType<typeof setTimeout> | undefined;
let pausedByLookup = false;
let lastSavedDocId: string | undefined;
let lastSavedMs = -1;
let lastSaveAt = 0;
let lastSentenceIdForGap: string | undefined;
let loadedSrc: string | undefined;
let pendingSeekMs: number | undefined;
let pendingAutoPlay = false;
let recordedPlayback = false;
const failedLocalSrcs = new Set<string>();

function applySource(a: HTMLAudioElement, src: string, rate: number, seekMs?: number, autoPlay = false) {
  loadedSrc = src;
  pendingSeekMs = seekMs && seekMs > 0 ? seekMs : undefined;
  pendingAutoPlay = autoPlay;
  a.defaultPlaybackRate = rate;
  a.playbackRate = rate;
  a.src = src;
}

function audio(): HTMLAudioElement {
  if (el) return el;
  el = new Audio();
  el.preload = 'metadata';
  const initRate = readRate();
  el.defaultPlaybackRate = initRate;
  el.playbackRate = initRate;

  el.addEventListener('loadstart', () => {
    if (!useAudio.getState().docId || !el?.getAttribute('src')) return;
    useAudio.setState({ loading: pendingAutoPlay, error: undefined });
  });
  el.addEventListener('waiting', () => {
    if (!useAudio.getState().docId || (el!.paused && !pendingAutoPlay)) return;
    useAudio.setState({ loading: true });
  });
  el.addEventListener('playing', () => {
    useAudio.setState({ playing: true, loading: false, error: undefined });
    if (!recordedPlayback && useAudio.getState().docId) {
      recordedPlayback = true;
      trackUsage('podcast_played');
    }
  });
  el.addEventListener('canplay', () => useAudio.setState({ loading: false }));
  el.addEventListener('loadedmetadata', () => {
    const st = useAudio.getState();
    const dur = Number.isFinite(el!.duration) && el!.duration > 0 ? Math.round(el!.duration * 1000) : 0;
    if (dur > 0) useAudio.setState({ durationMs: dur });
    el!.defaultPlaybackRate = st.rate;
    el!.playbackRate = st.rate;
    if (pendingSeekMs !== undefined) {
      const target = dur > 0 ? Math.min(dur, Math.max(0, pendingSeekMs)) : Math.max(0, pendingSeekMs);
      pendingSeekMs = undefined;
      try { el!.currentTime = target / 1000; } catch { /* */ }
    }
    if (pendingAutoPlay) {
      pendingAutoPlay = false;
      void el!.play().catch(e => useAudio.setState({ playing: false, loading: false, error: e instanceof Error ? e.message : tl('播放失败') }));
    }
  });
  el.addEventListener('play', () => {
    clearGap();
    useAudio.setState({ playing: true, loading: false, error: undefined });
  });
  el.addEventListener('pause', () => {
    useAudio.setState({ playing: false, loading: false });
    savePlayback(true);
  });
  el.addEventListener('ended', () => {
    const st = useAudio.getState();
    if (st.loopSentenceId) {
      const line = st.lines.find(l => l.id === st.loopSentenceId);
      if (line) { el!.currentTime = line.start_ms / 1000; void el!.play().catch(() => undefined); return; }
    }
    useAudio.setState({ playing: false });
    savePlayback(true);
  });
  el.addEventListener('error', () => {
    // close() 清空 src 后可能触发空的 error 事件，直接忽略
    if (!el?.getAttribute('src')) return;
    const st = useAudio.getState();
    if (!st.docId) return;
    // 本地音频文件损坏或被删除：不回退远程流式播放，标记失效并提示重新下载
    if (st.src) failedLocalSrcs.add(st.src);
    clearGap();
    pausedByLookup = false;
    pendingAutoPlay = false;
    loadedSrc = undefined;
    el.pause();
    el.removeAttribute('src');
    el.load();
    useAudio.setState({ src: undefined, downloaded: false, localBroken: true, playing: false, loading: false, error: tl('本地音频文件无法播放，请重新下载') });
  });
  el.addEventListener('timeupdate', () => {
    const ms = Math.round(el!.currentTime * 1000);
    const st = useAudio.getState();

    // A-B 区间复读
    if (st.abLoop.aMs != null && st.abLoop.bMs != null && ms >= st.abLoop.bMs) {
      el!.currentTime = st.abLoop.aMs / 1000;
      useAudio.setState({ currentMs: st.abLoop.aMs });
      return;
    }

    // 单句循环
    if (st.loopSentenceId) {
      const line = st.lines.find(l => l.id === st.loopSentenceId);
      if (line && line.end_ms > line.start_ms && ms >= line.end_ms + 120) {
        if (st.gapSec > 0 && !el!.paused) {
          el!.pause();
          clearGap();
          gapTimer = setTimeout(() => {
            if (!useAudio.getState().loopSentenceId) return;
            el!.currentTime = line.start_ms / 1000;
            void el!.play().catch(() => undefined);
          }, st.gapSec * 1000);
          return;
        }
        el!.currentTime = line.start_ms / 1000;
        useAudio.setState({ currentMs: line.start_ms });
        return;
      }
    }

    const active = findLineAt(st.lines, ms);
    const activeId = active?.id;

    // 句间自动停顿（便于消化/跟读）
    if (st.gapSec > 0 && !st.loopSentenceId && st.playing && lastSentenceIdForGap && activeId && activeId !== lastSentenceIdForGap) {
      const prev = st.lines.find(l => l.id === lastSentenceIdForGap);
      if (prev && ms >= prev.end_ms - 80 && ms - prev.end_ms < 2500) {
        lastSentenceIdForGap = activeId;
        el!.pause();
        clearGap();
        gapTimer = setTimeout(() => {
          if (useAudio.getState().docId === st.docId) void el!.play().catch(() => undefined);
        }, st.gapSec * 1000);
      }
    }
    lastSentenceIdForGap = activeId;

    useAudio.setState({ currentMs: ms, ...(activeId !== st.activeSentenceId ? { activeSentenceId: activeId } : {}) });
    savePlayback(false);
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => savePlayback(true));
  }
  return el;
}

function clearGap() {
  if (gapTimer) { clearTimeout(gapTimer); gapTimer = undefined; }
}

function savePlayback(force: boolean) {
  const st = useAudio.getState();
  if (!st.docId) return;
  const nowMs = Date.now();
  const rounded = Math.max(0, Math.round(st.currentMs));
  // 切集 / 关闭时先显式强制存盘，紧接着 a.pause() 触发的 pause 事件不再重复发同一条 RPC
  if (force && lastSavedDocId === st.docId && rounded === lastSavedMs && nowMs - lastSaveAt < 1000) return;
  if (!force && (nowMs - lastSaveAt < 5000 || (lastSavedDocId === st.docId && Math.abs(rounded - lastSavedMs) < 1500))) return;
  lastSaveAt = nowMs;
  lastSavedDocId = st.docId;
  lastSavedMs = rounded;
  void rpc.call('documents.playback', {
    id: st.docId,
    playback_ms: rounded,
    ...(st.durationMs > 0 ? { duration_ms: Math.round(st.durationMs) } : {}),
  }).catch(() => undefined);
}

function extractLines(sentences?: Sentence[]): TimedLine[] {
  if (!sentences?.length) return [];
  return sentences
    .filter(s => s.start_ms != null)
    .map(s => ({ id: s.id, text: s.text, start_ms: s.start_ms!, end_ms: s.end_ms ?? s.start_ms!, speaker: s.speaker }))
    .sort((a, b) => a.start_ms - b.start_ms);
}

function findLineAt(lines: TimedLine[], ms: number): TimedLine | undefined {
  if (!lines.length) return undefined;
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.start_ms <= ms + 150) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 ? lines[ans] : lines[0];
}

let mediaSessionBound = false;
function syncMediaSession(st: Pick<AudioState, 'title' | 'author' | 'cover'>) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    const artworkUrl = st.cover ? resolveImageSrc(st.cover) : undefined;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: st.title,
      artist: st.author || 'Tibi Radio',
      ...(artworkUrl ? { artwork: [{ src: artworkUrl }] } : {}),
    });
    if (!mediaSessionBound) {
      mediaSessionBound = true;
      navigator.mediaSession.setActionHandler('play', () => useAudio.getState().play());
      navigator.mediaSession.setActionHandler('pause', () => useAudio.getState().pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => useAudio.getState().skip(-5000));
      navigator.mediaSession.setActionHandler('seekforward', () => useAudio.getState().skip(5000));
      navigator.mediaSession.setActionHandler('previoustrack', () => useAudio.getState().jumpSentence(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => useAudio.getState().jumpSentence(1));
    }
  } catch { /* 忽略不支持的浏览器 */ }
}

export const useAudio = create<AudioState>((set, get) => ({
  title: '', downloaded: false, localBroken: false, playing: false, loading: false, currentMs: 0, durationMs: 0, rate: readRate(),
  lines: [], abLoop: {}, gapSec: 0, blindMode: false, revealedIds: [],

  clearLocalBroken(mediaPath) {
    const resolved = mediaPath ? resolveMediaSrc(mediaPath) : undefined;
    if (resolved) failedLocalSrcs.delete(resolved);
    else failedLocalSrcs.clear();
    const st = get();
    if (st.localBroken && (!mediaPath || st.mediaPath === mediaPath)) {
      set({ localBroken: false, error: undefined });
    }
  },

  loadEpisode(doc, sentences) {
    if (doc.kind !== 'episode' || !doc.episode) return;
    const prev = get();
    const ep = doc.episode;
    // 严格遵守“未下载不能播放”：仅解析本地已下载的 media_path，不回退远程 media_url 流式播放
    const localSrc = ep.media_path ? resolveMediaSrc(ep.media_path) : undefined;
    // 同一集刚完成新的本地下载时解除旧的失败标记，让修好的本地文件重新生效
    if (prev.docId === doc.id && !prev.mediaPath && ep.media_path && localSrc) {
      failedLocalSrcs.delete(localSrc);
    }
    const localBroken = Boolean(localSrc && failedLocalSrcs.has(localSrc));
    const downloaded = Boolean(localSrc && !localBroken);
    const nextSrc = downloaded ? localSrc : undefined;
    const lines = sentences ? extractLines(sentences) : prev.docId === doc.id ? prev.lines : [];

    // 同一集刷新元数据、逐字稿或下载状态
    if (prev.docId === doc.id) {
      const patch: Partial<AudioState> = {
        title: doc.title, author: doc.author, cover: doc.cover_path,
        mediaPath: ep.media_path, mediaUrl: ep.media_url,
        downloaded, localBroken,
        ...(ep.duration_ms && !prev.durationMs ? { durationMs: ep.duration_ms } : {}),
        ...(sentences ? { lines, activeSentenceId: findLineAt(lines, prev.currentMs)?.id } : {}),
      };
      if (!nextSrc && prev.src) {
        // 本地音频已被删除/清理或失效：立即停止播放并释放源
        clearGap();
        pausedByLookup = false;
        pendingAutoPlay = false;
        loadedSrc = undefined;
        const a = audio();
        a.pause();
        a.removeAttribute('src');
        a.load();
        patch.src = undefined;
        patch.playing = false;
        patch.loading = false;
      } else if (nextSrc && (!prev.src || (!prev.playing && !pausedByLookup && !gapTimer && prev.src !== nextSrc))) {
        const a = audio();
        applySource(a, nextSrc, prev.rate, prev.currentMs, false);
        patch.src = nextSrc;
        patch.error = undefined;
      }
      set(patch);
      return;
    }

    // 切到新一集：先把上一集进度存下来
    if (prev.docId) savePlayback(true);
    recordedPlayback = false;
    clearGap();
    pausedByLookup = false;
    pendingSeekMs = undefined;
    pendingAutoPlay = false;
    lastSavedDocId = doc.id;
    lastSavedMs = ep.playback_ms ?? 0;
    lastSentenceIdForGap = undefined;

    const a = audio();
    a.pause();
    const startMs = Math.max(0, ep.playback_ms ?? 0);
    if (nextSrc) {
      applySource(a, nextSrc, prev.rate, startMs, false);
    } else {
      loadedSrc = undefined;
      a.removeAttribute('src');
      a.load();
    }
    const active = findLineAt(lines, startMs);
    set({
      docId: doc.id, title: doc.title, author: doc.author, cover: doc.cover_path,
      mediaPath: ep.media_path, mediaUrl: ep.media_url, src: nextSrc, downloaded, localBroken,
      playing: false, loading: false,
      error: localBroken
        ? tl('本地音频文件无法播放，请重新下载')
        : !ep.media_path && !ep.media_url
          ? tl('没有可用的音频地址')
          : undefined,
      currentMs: startMs, durationMs: ep.duration_ms ?? 0,
      lines, activeSentenceId: active?.id, loopSentenceId: undefined, abLoop: {}, revealedIds: [],
    });
    if (downloaded) syncMediaSession({ title: doc.title, author: doc.author, cover: doc.cover_path });
  },

  updateSentences(docId, sentences) {
    if (get().docId !== docId) return;
    const lines = extractLines(sentences);
    set({ lines, activeSentenceId: findLineAt(lines, get().currentMs)?.id });
  },

  play() {
    clearGap();
    const st = get();
    if (!st.downloaded || !st.src) return;
    const a = audio();
    if (loadedSrc !== st.src) {
      set({ loading: true, error: undefined });
      applySource(a, st.src, st.rate, st.currentMs, true);
      return;
    }
    a.defaultPlaybackRate = st.rate;
    a.playbackRate = st.rate;
    if (a.readyState < 3) set({ loading: true });
    void a.play().catch(e => set({ playing: false, loading: false, error: e instanceof Error ? e.message : tl('播放失败') }));
  },

  pause() {
    clearGap();
    pausedByLookup = false;
    pendingAutoPlay = false;
    audio().pause();
  },

  toggle() {
    const st = get();
    if (!st.downloaded || !st.src) return;
    if (st.playing) st.pause(); else st.play();
  },

  seek(ms) {
    clearGap();
    const st = get();
    if (!st.downloaded || !st.src) return;
    const clamped = Math.max(0, st.durationMs > 0 ? Math.min(st.durationMs, ms) : ms);
    const a = audio();
    if (a.readyState >= 1) {
      pendingSeekMs = undefined;
      try { a.currentTime = clamped / 1000; } catch { pendingSeekMs = clamped; }
    } else {
      pendingSeekMs = clamped;
    }
    const active = findLineAt(st.lines, clamped);
    lastSentenceIdForGap = active?.id;
    set({ currentMs: clamped, activeSentenceId: active?.id });
  },

  skip(deltaMs) {
    const st = get();
    if (!st.downloaded || !st.src) return;
    st.seek(st.currentMs + deltaMs);
  },

  playSentence(sentenceId, autoPlay = true) {
    const st = get();
    if (!st.downloaded || !st.src) return;
    const line = st.lines.find(l => l.id === sentenceId);
    if (!line) return;
    get().seek(line.start_ms);
    if (st.loopSentenceId) set({ loopSentenceId: line.id });
    if (autoPlay && !get().playing) get().play();
  },

  jumpSentence(delta) {
    const st = get();
    if (!st.downloaded || !st.src) return;
    if (!st.lines.length) { get().skip(delta * 5000); return; }
    const curIdx = st.lines.findIndex(l => l.id === st.activeSentenceId);
    const nextIdx = Math.max(0, Math.min(st.lines.length - 1, (curIdx < 0 ? 0 : curIdx) + delta));
    const target = st.lines[nextIdx];
    if (target) get().playSentence(target.id, st.playing);
  },

  replaySentence() {
    const st = get();
    if (!st.downloaded || !st.src) return;
    const line = st.lines.find(l => l.id === st.activeSentenceId);
    if (line) get().playSentence(line.id, true);
    else get().skip(-5000);
  },

  setRate(rate) {
    const clamped = Math.max(0.5, Math.min(2.5, Math.round(rate * 100) / 100));
    const a = audio();
    a.defaultPlaybackRate = clamped;
    a.playbackRate = clamped;
    try { localStorage.setItem(RATE_KEY, String(clamped)); } catch { /* */ }
    set({ rate: clamped });
  },

  toggleLoopSentence() {
    const st = get();
    if (st.loopSentenceId) { set({ loopSentenceId: undefined }); return; }
    const id = st.activeSentenceId ?? st.lines[0]?.id;
    if (id) set({ loopSentenceId: id, abLoop: {} });
  },

  cycleAbLoop() {
    const st = get();
    if (st.abLoop.aMs == null) {
      set({ abLoop: { aMs: st.currentMs }, loopSentenceId: undefined });
    } else if (st.abLoop.bMs == null) {
      const aMs = Math.min(st.abLoop.aMs, st.currentMs);
      const bMs = Math.max(st.abLoop.aMs, st.currentMs);
      if (bMs - aMs < 500) set({ abLoop: {} });
      else { set({ abLoop: { aMs, bMs } }); get().seek(aMs); }
    } else {
      set({ abLoop: {} });
    }
  },

  clearAbLoop() { set({ abLoop: {} }); },

  setGapSec(sec) { set({ gapSec: sec }); },

  toggleBlind() {
    const on = !get().blindMode;
    set({ blindMode: on, revealedIds: [] });
  },

  revealSentence(id) {
    const cur = get().revealedIds;
    if (!cur.includes(id)) set({ revealedIds: [...cur, id] });
  },

  pauseForLookup() {
    if (get().playing || gapTimer !== undefined) {
      pausedByLookup = true;
      clearGap();
      audio().pause();
    }
  },

  resumeAfterLookup() {
    if (!pausedByLookup) return;
    pausedByLookup = false;
    const st = get();
    if (!st.downloaded || !st.src) return;
    const ms = Math.max(0, st.currentMs - 800);
    st.seek(ms);
    st.play();
  },

  close() {
    savePlayback(true);
    clearGap();
    pausedByLookup = false;
    pendingSeekMs = undefined;
    pendingAutoPlay = false;
    loadedSrc = undefined;
    const a = audio();
    a.pause();
    a.removeAttribute('src');
    // 通知媒体元素立即释放底层解码器并中止在途 Range 请求
    a.load();
    set({ docId: undefined, title: '', author: undefined, cover: undefined, mediaPath: undefined, mediaUrl: undefined, src: undefined, downloaded: false, localBroken: false, playing: false, loading: false, error: undefined, currentMs: 0, durationMs: 0, lines: [], activeSentenceId: undefined, loopSentenceId: undefined, abLoop: {}, revealedIds: [] });
  },
}));

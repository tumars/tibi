import type { DocumentSummary, Status } from '@tibi/core';
import { tl } from './i18n';

/**
 * 把句子按答案切成 前 / 词 / 后。只认整词（do 不会匹配 window），依次试原文词形和各词形，长的在前。
 * blankOthers：填空题把句子里别处出现的同一个词也遮住，不然答案就在题面上。
 */
export function splitAnswer(sentence: string, answers: string[], surface?: string, blankOthers = false) {
  const forms = [...new Set(answers.filter(Boolean))].sort((a, b) => b.length - a.length);
  const wordRe = (f: string, flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, flags);
  const blank = (s: string) => blankOthers ? forms.reduce((acc, f) => acc.replace(wordRe(f, 'giu'), '____'), s) : s;
  const at = (m: RegExpExecArray) => ({ before: blank(sentence.slice(0, m.index)), mid: m[0], after: blank(sentence.slice(m.index + m[0].length)) });
  for (const f of surface ? [surface, ...forms] : forms) {
    const m = wordRe(f, 'iu').exec(sentence);
    if (m) return at(m);
  }
  // 原句里是没记过的变形（卡片 discard、句子 discarded）：退一步认以它开头的词，免得把词接在句尾
  for (const f of forms) {
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\p{L}*`, 'iu').exec(sentence);
    if (m) return at(m);
  }
  return { before: sentence, mid: '', after: '' };
}

/** 词状态 → 着色 class（03 §6：只标用户标过的生词与学习中，生词荧光笔、学习中渐浅；5 / 97 / 98 / 无行 / 其他不标） */
export function wordClass(status: Status | number | undefined): string {
  if (status === undefined || !(status >= 0 && status <= 4)) return 'w';
  return `w s${status}`;
}

export const STATUS_NAMES: Record<number, string> = { 0: tl('生词'), 1: tl('见过'), 2: tl('眼熟'), 3: tl('认得'), 4: tl('熟悉'), 5: tl('掌握'), 97: tl('已知'), 98: tl('忽略') };
export const GENRE_NAMES: Record<string, string> = { tech: tl('技术'), news: tl('新闻'), lit: tl('文学'), academic: tl('学术'), general: tl('一般') };

/** 值得显示的来源：网址的域名、原文件名；粘贴的文字、内置示例这类不显示 */
export function docSource(d: Pick<DocumentSummary, 'source' | 'source_type'>): string | undefined {
  return ['url', 'file', 'image'].includes(d.source_type) ? d.source : undefined;
}

export function fmtMinutes(n: number) { return n < 1 ? tl('不到 1 分钟') : tl('约 {v0} 分钟', { v0: Math.round(n) }); }
export function fmtPct(n: number) { return `${Math.round(n * 100)}%`; }
export function fmtDate(ts?: number) { if (!ts) return ''; const d = new Date(ts); return tl('{v0} 月 {v1} 日', { v0: d.getMonth() + 1, v1: d.getDate() }); }
export function fmtAgo(ts?: number) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return tl('刚刚'); if (s < 3600) return tl('{v0} 分钟前', { v0: Math.floor(s / 60) }); if (s < 86400) return tl('{v0} 小时前', { v0: Math.floor(s / 3600) });
  const d = Math.floor(s / 86400); return d < 30 ? tl('{d} 天前', { d }) : fmtDate(ts);
}

/** 首页输入框的判断（R13）：网址或长段英文 → 导入；其余 → 问 Tibi */
export function classifyInput(text: string): 'url' | 'text' | 'ask' {
  const t = text.trim();
  if (/^https?:\/\/\S+$/i.test(t)) return 'url';
  if (t.length > 160) { const en = (t.match(/[A-Za-z]/g) ?? []).length; if (en / t.replace(/\s/g, '').length > 0.6) return 'text'; }
  return 'ask';
}

export function throttle<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t = 0; let timer: ReturnType<typeof setTimeout> | undefined; let last: A | undefined;
  const run = (...a: A) => { last = a; const now = Date.now(); if (now - t >= ms) { t = now; fn(...a); } else if (!timer) timer = setTimeout(() => { timer = undefined; t = Date.now(); fn(...last!); }, ms - (now - t)); };
  /** 还有一次等着没发的话，现在就发 */
  run.flush = () => { if (!timer) return; clearTimeout(timer); timer = undefined; t = Date.now(); fn(...last!); };
  /** 取消未触发的尾部调用 */
  run.cancel = () => { if (timer) { clearTimeout(timer); timer = undefined; } last = undefined; };
  return run;
}

/** 这次按键是输入法在用（选词、确认）。WebKit 确认时先结束组合再发 keydown，isComposing 已是 false，只有 keyCode 还是 229 */
export function isImeKey(e: KeyboardEvent) { return e.isComposing || e.keyCode === 229; }

/** 单词发音、句子朗读：走设置里选的引擎（系统语音 / Kokoro，lib/tts） */
export function speak(text: string) {
  void import('./tts').then(t => t.say(text)).catch(() => undefined);
}

/** 听写：按词对齐（LCS），返回每个原词是否写对，和准确率 */
export function alignWords(target: string, typed: string): { words: { w: string; ok: boolean }[]; accuracy: number } {
  const splitNorm = (s: string) => s
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .replace(/[^a-z0-9'-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(tok => tok && !/^['-]+$/.test(tok));
  const raw = target.split(/\s+/).filter(Boolean);
  const an: { idx: number; token: string }[] = [];
  raw.forEach((w, idx) => { for (const token of splitNorm(w)) an.push({ idx, token }); });
  const b = splitNorm(typed);
  const dp = Array.from({ length: an.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = an.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i]![j] = an[i]!.token === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const rawCounts = new Map<number, number>();
  const rawHits = new Map<number, number>();
  an.forEach(t => rawCounts.set(t.idx, (rawCounts.get(t.idx) ?? 0) + 1));
  let hitCount = 0;
  let i = 0, j = 0;
  while (i < an.length && j < b.length) {
    if (an[i]!.token === b[j]) {
      hitCount++;
      rawHits.set(an[i]!.idx, (rawHits.get(an[i]!.idx) ?? 0) + 1);
      i++; j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++; else j++;
  }
  const words = raw.map((w, k) => {
    const total = rawCounts.get(k) ?? 0;
    return { w, ok: total === 0 || (rawHits.get(k) ?? 0) === total };
  });
  return { words, accuracy: an.length ? Math.round((hitCount / an.length) * 100) : 0 };
}

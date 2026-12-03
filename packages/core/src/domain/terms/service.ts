import { j, now, type Database } from '../../db/driver.js';
import type { Dict } from '../../dict/types.js';
import type { Ctx } from '../../rpc/define.js';
import { TibiError, type Status, type Undo } from '../../types.js';
import { ensureCard, newCardsToday, startOfToday } from '../shared/cards.js';
import { recordUndo, registerUndo } from '../shared/undo.js';
import { uuidv7 } from '../../ids.js';
import { lemmatize } from '../text/lemma.js';
import { bumpEncounter, getTerm, getTermByText, insertContext, insertTerm, readProfile, setTermStatus, hasPrimaryContext, contextExists, type TermRow } from './repo.js';
import { shortGloss } from './views.js';

/** 词汇的写操作（R5 点词、改状态、加入生词本、短语、暂停、移出），都带审计与撤销 */

const DAY = 86_400_000;

/** 每日新卡上限之外的卡排到后面几天：第 k 张超出的卡顺延 ceil(k / limit) 天 */
export async function dueForNewCard(db: Database, limit: number, t: number = now()): Promise<number> {
  const made = await newCardsToday(db, startOfToday(t));
  if (made < limit) return t;
  const over = made - limit + 1;
  return startOfToday(t) + Math.ceil(over / Math.max(1, limit)) * DAY;
}

/**
 * 点词（terms.lookup 的写部分，R5）：用户自己标的生词（status = 0）点开后设为 1 并建卡；
 * 没有行的词只是查一下，什么都不写——生词只来自用户明确的标记（加入生词本 / mark_term）。其他状态不变。
 */
export async function touchOnLookup(db: Database, _dict: Dict, lemma: string, _display: string, document_id: string | null): Promise<{ term?: TermRow; status_change?: { from: Status; to: Status }; card_created: boolean }> {
  const term = await getTermByText(db, lemma);
  if (!term || term.deleted_at) return { card_created: false };
  if (term.status !== 0) return { term, card_created: false };
  const profile = await readProfile(db);
  const prev = await setTermStatus(db, term, 1, 'lookup', { document_id, in_wordbook: true });
  const due = await dueForNewCard(db, profile.daily_new_cards);
  const { created } = await ensureCard(db, term.id, { due });
  return { term: (await getTerm(db, term.id))!, status_change: { from: prev, to: 1 }, card_created: created };
}

export interface StatusChange { id: string; from: Status; from_source: string; in_wordbook: number; card_suspended: number | null }

/** 改熟练度（terms.setStatus、mark_term）：5 / 97 / 98 暂停卡片，97 不建卡；0–4 加入生词本并建卡 */
export async function applyStatus(ctx: Ctx, ids: string[], status: Status, source: string, document_id: string | null = null, opts: { recordAudit?: boolean } = {}): Promise<{ changed: number; undo: Undo; changes: StatusChange[] }> {
  const db = ctx.db;
  const changes: StatusChange[] = [];
  await db.transaction(async tx => {
    for (const id of ids) {
      const term = await getTerm(tx, id);
      if (!term || term.deleted_at) continue;
      const card = await tx.get<{ suspended: number }>('SELECT suspended FROM cards WHERE term_id = ? AND deleted_at IS NULL', [id]);
      changes.push({ id, from: term.status as Status, from_source: term.status_source, in_wordbook: term.in_wordbook, card_suspended: card ? card.suspended : null });
      const toWordbook = status >= 0 && status <= 4;
      await setTermStatus(tx, term, status, source, { document_id, in_wordbook: toWordbook ? true : undefined });
      if (toWordbook) {
        const profile = await readProfile(tx);
        await ensureCard(tx, id, { due: await dueForNewCard(tx, profile.daily_new_cards) });
        await tx.run('UPDATE cards SET suspended = 0, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [now(), id]);
      } else {
        await tx.run('UPDATE cards SET suspended = 1, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [now(), id]);
      }
    }
  });
  const undo = opts.recordAudit === false
    ? { undo_id: '', expires_at: 0 }
    : await recordUndo(db, ctx, { tool: 'terms.setStatus', args: { ids, status, source }, undo_payload: { changes } });
  if (changes.length) {
    ctx.events.emit('data.changed', { table: 'terms', ids: changes.map(c => c.id) });
    ctx.events.emit('data.changed', { table: 'cards', ids: changes.map(c => c.id) });
  }
  return { changed: changes.length, undo, changes };
}

registerUndo<{ changes: StatusChange[] }>('terms.setStatus', async (p, ctx) => {
  for (const c of p.changes) {
    const t = now();
    await ctx.db.run('UPDATE terms SET status = ?, status_source = ?, in_wordbook = ?, status_changed_at = ?, updated_at = ? WHERE id = ?', [c.from, c.from_source, c.in_wordbook, t, t, c.id]);
    await ctx.db.run('INSERT INTO term_status_log(id, term_id, status, source, created_at) VALUES (?,?,?,?,?)', [uuidv7(), c.id, c.from, 'undo', t]);
    if (c.card_suspended !== null) await ctx.db.run('UPDATE cards SET suspended = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [c.card_suspended, t, c.id]);
    else await ctx.db.run('UPDATE cards SET deleted_at = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL AND reps = 0', [t, t, c.id]);
  }
  ctx.events.emit('data.changed', { table: 'terms', ids: p.changes.map(c => c.id) });
  ctx.events.emit('data.changed', { table: 'cards', ids: p.changes.map(c => c.id) });
});

/**
 * 按文字标一个词（terms.mark：词卡上点熟练度 / 忽略 / 其实认识）。没有词条行时现建：
 * 0–4 走加入生词本（建卡、记语境）再改到目标状态；5 / 97 / 98 只建行记状态，不进生词本、不建卡。
 * 返回的撤销：新建的行整条撤掉，已有的行退回原状态。
 */
export async function markTerm(ctx: Ctx, text: string, status: Status, sentence_id?: string, source: string = 'user'): Promise<{ term: TermRow; previous?: Status; undo: Undo }> {
  const raw = text.trim(); const isPhrase = /\s/.test(raw); const kind = isPhrase ? 'phrase' : 'word';
  const lemma = isPhrase ? raw.toLowerCase().replace(/\s+/g, ' ') : await lemmatize(raw.toLowerCase(), ctx.dict);
  const existing = await getTermByText(ctx.db, lemma, kind);
  if (existing && !existing.deleted_at) {
    const r = await applyStatus(ctx, [existing.id], status, source);
    return { term: (await getTerm(ctx.db, existing.id))!, previous: existing.status as Status, undo: r.undo };
  }
  if (status >= 0 && status <= 4) {
    if (existing?.deleted_at) await ctx.db.run('UPDATE terms SET deleted_at = NULL, in_wordbook = 0, updated_at = ? WHERE id = ?', [now(), existing.id]);
    // 马上要改到点的那一档：先建时不记"生词"那条历史（term_status_log 只追加，记了就删不掉），也不产生冗余中间审计记录
    const added = await addWords(ctx, [{ text: raw, sentence_id, ...(status !== 0 ? { skipLog: true } : {}) }], { recordAudit: false });
    const term = added.created[0] ?? added.existed[0];
    if (!term) throw new TibiError('not_found', '找不到这个词');
    if (status !== 0) await applyStatus(ctx, [term.id], status, source, null, { recordAudit: false });
    const undo = await recordUndo(ctx.db, ctx, { tool: 'terms.mark', args: { text, status }, undo_payload: { id: term.id } });
    return { term: (await getTerm(ctx.db, term.id))!, undo };
  }
  const entry = isPhrase ? undefined : await ctx.dict.lookup(lemma);
  let term: TermRow;
  if (existing) {
    await ctx.db.run('UPDATE terms SET deleted_at = NULL, in_wordbook = 0, updated_at = ? WHERE id = ?', [now(), existing.id]);
    await setTermStatus(ctx.db, (await getTerm(ctx.db, existing.id))!, status, source);
    term = (await getTerm(ctx.db, existing.id))!;
  } else {
    term = await insertTerm(ctx.db, { kind, text: lemma, display: isPhrase ? raw : lemma, status, status_source: source, short_gloss: shortGloss(entry?.translation), seen_at: now() });
    await ctx.db.run('INSERT INTO term_status_log(id, term_id, status, source, created_at) VALUES (?,?,?,?,?)', [uuidv7(), term.id, status, source, now()]);
  }
  const undo = await recordUndo(ctx.db, ctx, { tool: 'terms.mark', args: { text, status }, undo_payload: { id: term.id } });
  ctx.events.emit('data.changed', { table: 'terms', ids: [term.id] });
  return { term, undo };
}
registerUndo<{ id: string }>('terms.mark', async (p, ctx) => {
  const t = now();
  await ctx.db.run('UPDATE terms SET deleted_at = ?, in_wordbook = 0, updated_at = ? WHERE id = ?', [t, t, p.id]);
  await ctx.db.run('UPDATE cards SET deleted_at = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [t, t, p.id]);
  await ctx.db.run('UPDATE term_contexts SET deleted_at = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [t, t, p.id]);
  ctx.events.emit('data.changed', { table: 'terms', ids: [p.id] });
  ctx.events.emit('data.changed', { table: 'cards', ids: [p.id] });
});

/** 生词本"添加"（terms.add / add_to_wordbook）：查词典补释义，用词典例句做语境 */
export async function addWords(ctx: Ctx, entries: { text: string; meaning?: string; sentence_id?: string; /** 调用方随后会改状态并记历史 */ skipLog?: boolean }[], opts: { recordAudit?: boolean } = {}): Promise<{ created: TermRow[]; existed: TermRow[]; undo: Undo }> {
  const created: TermRow[] = []; const existed: TermRow[] = [];
  const profile = await readProfile(ctx.db);
  await ctx.db.transaction(async tx => {
    for (const e of entries) {
      const raw = e.text.trim(); if (!raw) continue;
      const isPhrase = /\s/.test(raw);
      const lemma = isPhrase ? raw.toLowerCase().replace(/\s+/g, ' ') : await lemmatize(raw.toLowerCase(), ctx.dict);
      let term = await getTermByText(tx, lemma, isPhrase ? 'phrase' : 'word');
      if (term && term.deleted_at == null && term.in_wordbook && term.status >= 0 && term.status <= 4) { existed.push(term); continue; }
      const entry = isPhrase ? undefined : await ctx.dict.lookup(lemma);
      if (!term) {
        term = await insertTerm(tx, { kind: isPhrase ? 'phrase' : 'word', text: lemma, display: isPhrase ? raw : lemma, status: 0, status_source: 'user', meaning: e.meaning, short_gloss: shortGloss(entry?.translation), in_wordbook: true });
        if (!e.skipLog) await tx.run('INSERT INTO term_status_log(id, term_id, status, source, created_at) VALUES (?,?,?,?,?)', [uuidv7(), term.id, 0, 'user', now()]);
      } else {
        if (term.deleted_at != null) await tx.run('UPDATE terms SET deleted_at = NULL, updated_at = ? WHERE id = ?', [now(), term.id]);
        await setTermStatus(tx, term, term.deleted_at == null && term.status >= 0 && term.status <= 4 ? (term.status as Status) : 0, 'user', { in_wordbook: true });
        if (e.meaning) await tx.run('UPDATE terms SET meaning = ?, updated_at = ? WHERE id = ?', [e.meaning, now(), term.id]);
        // 旧行可能没存短释义（标过已知 / 忽略的词），补上，行间释义要用
        const sg = term.short_gloss ? undefined : shortGloss(entry?.translation);
        if (sg) await tx.run('UPDATE terms SET short_gloss = ?, updated_at = ? WHERE id = ?', [sg, now(), term.id]);
        term = (await getTerm(tx, term.id))!;
      }
      if (e.sentence_id) {
        if (!(await contextExists(tx, term.id, e.sentence_id))) {
          const s = await tx.get<{ section_id: string }>('SELECT section_id FROM sentences WHERE id = ?', [e.sentence_id]);
          const doc = s ? await tx.get<{ document_id: string }>('SELECT document_id FROM sections WHERE id = ?', [s.section_id]) : undefined;
          await insertContext(tx, { term_id: term.id, source: 'article', sentence_id: e.sentence_id, document_id: doc?.document_id ?? null, is_primary: !(await hasPrimaryContext(tx, term.id)) });
          // 在文章里点的词：这一句就是遇见了一次（和短语一样），不然生词本里"遇见 0"、详情里却有一句
          await bumpEncounter(tx, term.id, 1, now());
        }
      } else if (!(await hasPrimaryContext(tx, term.id))) {
        const ex = (await ctx.dict.examples?.(lemma))?.[0];
        if (ex) await insertContext(tx, { term_id: term.id, source: 'dictionary', text: ex.en, is_primary: true });
      }
      await ensureCard(tx, term.id, { due: await dueForNewCard(tx, profile.daily_new_cards) });
      created.push(term);
    }
  });
  const undo = opts.recordAudit === false
    ? { undo_id: '', expires_at: 0 }
    : await recordUndo(ctx.db, ctx, { tool: 'terms.add', args: { entries }, undo_payload: { ids: created.map(t => t.id) } });
  if (created.length) ctx.events.emit('data.changed', { table: 'terms', ids: created.map(t => t.id) });
  return { created, existed, undo };
}

registerUndo<{ ids: string[] }>('terms.add', async (p, ctx) => {
  const t = now();
  for (const id of p.ids) {
    await ctx.db.run('UPDATE terms SET in_wordbook = 0, updated_at = ? WHERE id = ?', [t, id]);
    await ctx.db.run('UPDATE cards SET deleted_at = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [t, t, id]);
  }
  ctx.events.emit('data.changed', { table: 'terms', ids: p.ids });
});

/** 标为短语（terms.addPhrase / add_phrase）：选中的几个词成一条 phrase，之后全文自动识别 */
export async function addPhrase(ctx: Ctx, text: string, sentence_id: string, surface: string, meaning?: string): Promise<{ term: TermRow; undo?: Undo }> {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!/\s/.test(norm)) throw new TibiError('invalid_params', '短语至少要两个词');
  const sentence = await ctx.db.get('SELECT id FROM sentences WHERE id = ? AND deleted_at IS NULL', [sentence_id]);
  if (!sentence) throw new TibiError('not_found', '找不到这句话');
  const profile = await readProfile(ctx.db);
  let term: TermRow | undefined;
  let changed = false;
  await ctx.db.transaction(async tx => {
    term = await getTermByText(tx, norm, 'phrase');
    // 包括已知 / 忽略条目：重复操作不改状态、不建卡、不产生会删除旧词的撤销。
    if (term && !term.deleted_at) return;
    changed = true;
    const t = now();
    if (term) {
      await tx.run('UPDATE terms SET deleted_at = NULL, updated_at = ? WHERE id = ?', [t, term.id]);
      await setTermStatus(tx, term, 1, 'user', { in_wordbook: true });
    } else {
      term = await insertTerm(tx, { kind: 'phrase', text: norm, display: text.trim(), status: 1, status_source: 'user', meaning, in_wordbook: true, seen_at: t });
      await tx.run('INSERT INTO term_status_log(id, term_id, status, source, created_at) VALUES (?,?,?,?,?)', [uuidv7(), term.id, 1, 'user', t]);
    }
    const s = await tx.get<{ section_id: string }>('SELECT section_id FROM sentences WHERE id = ?', [sentence_id]);
    const doc = await tx.get<{ document_id: string }>('SELECT document_id FROM sections WHERE id = ?', [s!.section_id]);
    if (!(await contextExists(tx, term.id, sentence_id))) await insertContext(tx, { term_id: term.id, source: 'article', sentence_id, document_id: doc?.document_id ?? null, surface, is_primary: !(await hasPrimaryContext(tx, term.id)) });
    await tx.run('UPDATE terms SET encounter_count = encounter_count + 1, last_seen_at = ?, updated_at = ? WHERE id = ?', [t, t, term.id]);
    await ensureCard(tx, term.id, { due: await dueForNewCard(tx, profile.daily_new_cards) });
    await tx.run('UPDATE cards SET suspended = 0, updated_at = ? WHERE term_id = ?', [t, term.id]);
  });
  if (!changed) return { term: term! };
  const undo = await recordUndo(ctx.db, ctx, { tool: 'terms.addPhrase', args: { text, sentence_id }, undo_payload: { id: term!.id } });
  ctx.events.emit('data.changed', { table: 'terms', ids: [term!.id] });
  return { term: (await getTerm(ctx.db, term!.id))!, undo };
}
registerUndo<{ id: string }>('terms.addPhrase', async (p, ctx) => {
  const t = now();
  await ctx.db.run('UPDATE terms SET deleted_at = ?, in_wordbook = 0, updated_at = ? WHERE id = ?', [t, t, p.id]);
  await ctx.db.run('UPDATE term_contexts SET deleted_at = ?, updated_at = ? WHERE term_id = ?', [t, t, p.id]);
  await ctx.db.run('UPDATE cards SET deleted_at = ?, updated_at = ? WHERE term_id = ? AND deleted_at IS NULL', [t, t, p.id]);
  ctx.events.emit('data.changed', { table: 'terms', ids: [p.id] });
  ctx.events.emit('data.changed', { table: 'cards', ids: [p.id] });
});

/** 难词暂停复习 N 天 */
export async function pauseTerms(ctx: Ctx, ids: string[], days: number): Promise<{ changed: number; undo: Undo }> {
  const until = now() + days * DAY;
  const prev = await ctx.db.all<{ id: string; paused_until: number | null }>(`SELECT id, paused_until FROM terms WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  await ctx.db.run(`UPDATE terms SET paused_until = ?, updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [until, now(), ...ids]);
  const undo = await recordUndo(ctx.db, ctx, { tool: 'terms.pause', args: { ids, days }, undo_payload: { prev } });
  ctx.events.emit('data.changed', { table: 'terms', ids });
  return { changed: prev.length, undo };
}
registerUndo<{ prev: { id: string; paused_until: number | null }[] }>('terms.pause', async (p, ctx) => {
  for (const r of p.prev) await ctx.db.run('UPDATE terms SET paused_until = ?, updated_at = ? WHERE id = ?', [r.paused_until, now(), r.id]);
  ctx.events.emit('data.changed', { table: 'terms', ids: p.prev.map(r => r.id) });
});

/** 移出生词本：in_wordbook = 0，卡片软删，review_logs 保留 */
export async function removeTerms(ctx: Ctx, ids: string[]): Promise<Undo> {
  const t = now();
  const prev = await ctx.db.all<{ id: string; in_wordbook: number }>(`SELECT id, in_wordbook FROM terms WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  await ctx.db.transaction(async tx => {
    await tx.run(`UPDATE terms SET in_wordbook = 0, updated_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`, [t, ...ids]);
    await tx.run(`UPDATE cards SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND term_id IN (${ids.map(() => '?').join(',')})`, [t, t, ...ids]);
  });
  const undo = await recordUndo(ctx.db, ctx, { tool: 'terms.remove', args: { ids }, undo_payload: { prev } });
  ctx.events.emit('data.changed', { table: 'terms', ids });
  ctx.events.emit('data.changed', { table: 'cards', ids });
  return undo;
}
registerUndo<{ prev: { id: string; in_wordbook: number }[] }>('terms.remove', async (p, ctx) => {
  const t = now();
  for (const r of p.prev) {
    await ctx.db.run('UPDATE terms SET in_wordbook = ?, updated_at = ? WHERE id = ?', [r.in_wordbook, t, r.id]);
    await ctx.db.run('UPDATE cards SET deleted_at = NULL, updated_at = ? WHERE term_id = ?', [t, r.id]);
  }
  const ids = p.prev.map(r => r.id);
  ctx.events.emit('data.changed', { table: 'terms', ids });
  ctx.events.emit('data.changed', { table: 'cards', ids });
});

/** 讲解技能把语境释义写回（set_context_meaning） */
export async function setContextMeaning(db: Database, term_id: string, sentence_id: string, meaning: string): Promise<void> {
  const t = now();
  const r = await db.run('UPDATE term_contexts SET meaning_in_context = ?, updated_at = ? WHERE term_id = ? AND sentence_id = ? AND deleted_at IS NULL', [meaning, t, term_id, sentence_id]);
  if (!r.changes) {
    const s = await db.get<{ section_id: string }>('SELECT section_id FROM sentences WHERE id = ?', [sentence_id]);
    const doc = s ? await db.get<{ document_id: string }>('SELECT document_id FROM sections WHERE id = ?', [s.section_id]) : undefined;
    await insertContext(db, { term_id, source: 'article', sentence_id, document_id: doc?.document_id ?? null, meaning_in_context: meaning, is_primary: !(await hasPrimaryContext(db, term_id)) });
  }
}

/**
 * 没有词条行的词（用户没标过，只是点开看看）也缓存语境释义：并进这句的 ai_results（scope = sentence, task = context_meanings），
 * 和内置示例的预生成结果同一个位置。查词不建词条，所以不能写 term_contexts。
 */
export async function cacheSentenceMeaning(db: Database, sentence_id: string, lemma: string, meaning: string): Promise<void> {
  const t = now();
  await db.transaction(async tx => {
    const row = await tx.get<{ id: string; output: string }>("SELECT id, output FROM ai_results WHERE scope = 'sentence' AND target_id = ? AND task = 'context_meanings' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [sentence_id]);
    if (row) { await tx.run('UPDATE ai_results SET output = ?, updated_at = ? WHERE id = ?', [j.str({ ...j.parse<Record<string, string>>(row.output, {}), [lemma]: meaning }), t, row.id]); return; }
    await tx.run("INSERT OR REPLACE INTO ai_results(id, scope, target_id, task, prompt_version, model, output, created_at, updated_at, deleted_at) VALUES (?, 'sentence', ?, 'context_meanings', '1', 'lookup', ?, ?, ?, NULL)", [uuidv7(), sentence_id, j.str({ [lemma]: meaning }), t, t]);
  });
}

/** 语境释义缓存：先看 term_contexts，再看内置示例预生成的 ai_results（scope = sentence, task = context_meanings） */
export async function contextMeaning(db: Database, term_id: string | undefined, lemma: string, sentence_id: string): Promise<string | undefined> {
  if (term_id) {
    const c = await db.get<{ meaning_in_context: string | null }>('SELECT meaning_in_context FROM term_contexts WHERE term_id = ? AND sentence_id = ? AND deleted_at IS NULL', [term_id, sentence_id]);
    if (c?.meaning_in_context) return c.meaning_in_context;
  }
  const ai = await db.get<{ output: string }>("SELECT output FROM ai_results WHERE scope = 'sentence' AND target_id = ? AND task = 'context_meanings' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [sentence_id]);
  if (ai) { const m = j.parse<Record<string, string>>(ai.output, {}); if (m[lemma]) return m[lemma]; }
  return undefined;
}

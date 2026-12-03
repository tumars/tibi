import { j, now, type Database, type Row } from '../../db/driver.js';
import { uuidv7 } from '../../ids.js';
import type { AiStatus, Document, DocumentSummary, Genre, Kind, Token, TranscriptSource } from '../../types.js';

/** documents / sections / sentences / tags 的仓储（01 §2、17 §4） */

export interface DocumentRow extends Row {
  id: string; title: string; author: string | null; kind: Kind; genre: Genre; source_type: string; source_uri: string | null; lang: string; content_hash: string;
  original_path: string | null; cover_path: string | null; published_at: number | null; word_count: number; section_count: number; status: string; process_error: string | null;
  ai_status: string; difficulty_cefr: string | null; rare_ratio: number | null; progress: number; last_section_id: string | null; is_favorite: number; is_archived: number; shelved: number;
  media_url: string | null; media_path: string | null; duration_ms: number | null; playback_ms: number; transcript_source: string | null;
  created_at: number; updated_at: number; last_read_at: number | null; finished_at: number | null; deleted_at: number | null;
}
export interface SectionMetaRow extends Row { id: string; document_id: string; idx: number; title: string; word_count: number; status: string; ai_status: string; tokenizer_version: string | null; progress: number; last_sentence_id: string | null; finished_at: number | null; deleted_at: number | null }
export interface SectionRow extends SectionMetaRow { content_md: string }
export interface SentenceRow extends Row { id: string; section_id: string; paragraph_idx: number; block_type: string; idx: number; text: string; tokens: string; translation: string | null; start_ms: number | null; end_ms: number | null; speaker: string | null }

export const DOC_COLS = 'id, title, author, kind, genre, source_type, source_uri, lang, content_hash, original_path, cover_path, published_at, word_count, section_count, status, process_error, ai_status, difficulty_cefr, rare_ratio, progress, last_section_id, is_favorite, is_archived, shelved, media_url, media_path, duration_ms, playback_ms, transcript_source, created_at, updated_at, last_read_at, finished_at, deleted_at';
const SEC_META_COLS = 'id, document_id, idx, title, word_count, status, ai_status, tokenizer_version, progress, last_sentence_id, finished_at, deleted_at';
const SEC_COLS = `id, document_id, idx, title, content_md, word_count, status, ai_status, tokenizer_version, progress, last_sentence_id, finished_at, deleted_at`;
export const TOKENIZER_VERSION = 'tibi-1';
export const WPM = 200;

export const getDocument = (db: Database, id: string) => db.get<DocumentRow>(`SELECT ${DOC_COLS} FROM documents WHERE id = ?`, [id]);
export const getDocumentByHash = (db: Database, hash: string) => db.get<DocumentRow>(`SELECT ${DOC_COLS} FROM documents WHERE content_hash = ? AND deleted_at IS NULL`, [hash]);
export const getDocumentByMediaUrl = (db: Database, url: string) => db.get<DocumentRow>(`SELECT ${DOC_COLS} FROM documents WHERE media_url = ? AND deleted_at IS NULL`, [url]);
export const getSection = (db: Database, id: string) => db.get<SectionRow>(`SELECT ${SEC_COLS} FROM sections WHERE id = ?`, [id]);
export const listSections = (db: Database, document_id: string) => db.all<SectionRow>(`SELECT ${SEC_COLS} FROM sections WHERE document_id = ? AND deleted_at IS NULL ORDER BY idx`, [document_id]);
/** 不读 content_md 大文本：列表、目录、进度计算与重标注场景用 */
export const listSectionsMeta = (db: Database, document_id: string) => db.all<SectionMetaRow>(`SELECT ${SEC_META_COLS} FROM sections WHERE document_id = ? AND deleted_at IS NULL ORDER BY idx`, [document_id]);
export const listSentences = (db: Database, section_id: string) => db.all<SentenceRow>('SELECT id, section_id, paragraph_idx, block_type, idx, text, tokens, translation, start_ms, end_ms, speaker FROM sentences WHERE section_id = ? AND deleted_at IS NULL ORDER BY idx', [section_id]);

export interface NewDocument {
  title: string; author?: string; kind: Kind; genre: Genre; source_type: string; source_uri?: string; lang: string; content_hash: string;
  word_count: number; section_count: number; published_at?: number; cover_path?: string; original_path?: string;
  /** false：从订阅/电台里直接读的，不进书架 */ shelved?: boolean;
  /** true：创建时直接标为收藏 */ is_favorite?: boolean;
  media_url?: string; media_path?: string; duration_ms?: number; transcript_source?: TranscriptSource;
}

export async function insertDocument(db: Database, d: NewDocument): Promise<string> {
  const id = uuidv7(); const t = now();
  await db.run(
    'INSERT INTO documents(id, title, author, kind, genre, source_type, source_uri, lang, content_hash, original_path, cover_path, published_at, word_count, section_count, status, is_favorite, shelved, media_url, media_path, duration_ms, playback_ms, transcript_source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, d.title, d.author ?? null, d.kind, d.genre, d.source_type, d.source_uri ?? null, d.lang, d.content_hash, d.original_path ?? null, d.cover_path ?? null, d.published_at ?? null, d.word_count, d.section_count, 'processing', d.is_favorite ? 1 : 0, d.shelved === false ? 0 : 1, d.media_url ?? null, d.media_path ?? null, d.duration_ms ?? null, 0, d.transcript_source ?? null, t, t],
  );
  return id;
}

/** 已收藏文档的本地音频逻辑路径（自动 LRU 清理与一键清缓存时受保护） */
export async function favoriteMediaPaths(db: Database): Promise<string[]> {
  const rows = await db.all<{ media_path: string }>(
    'SELECT media_path FROM documents WHERE is_favorite = 1 AND media_path IS NOT NULL AND deleted_at IS NULL',
  );
  return rows.map(r => r.media_path);
}

/** 已收藏电台单集总数（电台侧栏「已收藏」角标） */
export async function favoriteEpisodeCount(db: Database): Promise<number> {
  const r = await db.get<{ n: number }>(
    "SELECT count(*) AS n FROM documents WHERE kind = 'episode' AND is_favorite = 1 AND deleted_at IS NULL",
  );
  return Number(r?.n ?? 0);
}

export async function insertSection(db: Database, s: { document_id: string; idx: number; title: string; content_md: string; word_count: number }): Promise<string> {
  const id = uuidv7(); const t = now();
  await db.run('INSERT INTO sections(id, document_id, idx, title, content_md, word_count, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', [id, s.document_id, s.idx, s.title, s.content_md, s.word_count, 'pending', t, t]);
  return id;
}

export async function insertSentence(db: Database, s: { section_id: string; paragraph_idx: number; block_type: string; idx: number; text: string; tokens?: Token[]; start_ms?: number; end_ms?: number; speaker?: string }): Promise<string> {
  const id = uuidv7(); const t = now();
  await db.run(
    'INSERT INTO sentences(id, section_id, paragraph_idx, block_type, idx, text, tokens, start_ms, end_ms, speaker, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, s.section_id, s.paragraph_idx, s.block_type, s.idx, s.text, j.str(s.tokens ?? []), s.start_ms ?? null, s.end_ms ?? null, s.speaker ?? null, t, t],
  );
  return id;
}

export async function documentTags(db: Database, document_id: string): Promise<string[]> {
  return (await db.all<{ name: string }>('SELECT tg.name FROM document_tags dt JOIN tags tg ON tg.id = dt.tag_id WHERE dt.document_id = ? AND dt.deleted_at IS NULL AND tg.deleted_at IS NULL ORDER BY tg.name', [document_id])).map(r => r.name);
}

/** 批量查多篇文章的标签（书架列表用，避免 N+1） */
export async function documentTagsMap(db: Database, document_ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!document_ids.length) return out;
  for (let i = 0; i < document_ids.length; i += 400) {
    const chunk = document_ids.slice(i, i + 400);
    const rows = await db.all<{ document_id: string; name: string }>(
      `SELECT dt.document_id, tg.name FROM document_tags dt JOIN tags tg ON tg.id = dt.tag_id
       WHERE dt.document_id IN (${chunk.map(() => '?').join(',')}) AND dt.deleted_at IS NULL AND tg.deleted_at IS NULL ORDER BY tg.name`,
      chunk,
    );
    for (const r of rows) { const arr = out.get(r.document_id) ?? []; arr.push(r.name); out.set(r.document_id, arr); }
  }
  return out;
}

/** 批量查多篇文章的开头一句（书架列表用，避免 N+1） */
export async function excerptsMap(db: Database, document_ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!document_ids.length) return out;
  for (let i = 0; i < document_ids.length; i += 400) {
    const chunk = document_ids.slice(i, i + 400);
    const rows = await db.all<{ document_id: string; text: string }>(
      `SELECT document_id, text FROM (
         SELECT sec.document_id, s.text, ROW_NUMBER() OVER (PARTITION BY sec.document_id ORDER BY sec.idx, s.idx) AS rn
         FROM sentences s JOIN sections sec ON sec.id = s.section_id
         WHERE sec.document_id IN (${chunk.map(() => '?').join(',')}) AND sec.deleted_at IS NULL AND s.block_type = 'prose' AND s.deleted_at IS NULL
       ) WHERE rn = 1`,
      chunk,
    );
    for (const r of rows) out.set(r.document_id, r.text);
  }
  return out;
}

/** 批量查多本书的章节元数据（书架列表用，避免 N+1 与读 content_md） */
export async function sectionsMetaMap(db: Database, document_ids: string[]): Promise<Map<string, SectionMetaRow[]>> {
  const out = new Map<string, SectionMetaRow[]>();
  if (!document_ids.length) return out;
  for (let i = 0; i < document_ids.length; i += 400) {
    const chunk = document_ids.slice(i, i + 400);
    const rows = await db.all<SectionMetaRow>(
      `SELECT ${SEC_META_COLS} FROM sections WHERE document_id IN (${chunk.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY document_id, idx`,
      chunk,
    );
    for (const r of rows) { const arr = out.get(r.document_id) ?? []; arr.push(r); out.set(r.document_id, arr); }
  }
  return out;
}

/** 加标签（没有的标签新建；大小写不敏感去重） */
export async function setDocumentTags(db: Database, document_id: string, names: string[], opts: { source?: 'user' | 'tibi'; replace?: boolean } = {}): Promise<string[]> {
  const t = now();
  const clean = [...new Set(names.map(n => n.trim()).filter(Boolean))];
  if (opts.replace) await db.run('UPDATE document_tags SET deleted_at = ?, updated_at = ? WHERE document_id = ? AND deleted_at IS NULL', [t, t, document_id]);
  for (const name of clean) {
    let tag = await db.get<{ id: string; deleted_at: number | null }>('SELECT id, deleted_at FROM tags WHERE name = ? COLLATE NOCASE', [name]);
    if (tag?.deleted_at) { await db.run('UPDATE tags SET deleted_at = NULL, updated_at = ? WHERE id = ?', [t, tag.id]); }
    if (!tag) { const id = uuidv7(); await db.run('INSERT INTO tags(id, name, created_at, updated_at) VALUES (?,?,?,?)', [id, name, t, t]); tag = { id, deleted_at: null }; }
    await db.run('INSERT INTO document_tags(document_id, tag_id, source, created_at, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(document_id, tag_id) DO UPDATE SET deleted_at = NULL, updated_at = excluded.updated_at', [document_id, tag.id, opts.source ?? 'user', t, t]);
  }
  return documentTags(db, document_id);
}

/** 书架卡片上的"开头一句"：第一个 prose 句子（01 待定事项：不另存字段） */
export async function excerptOf(db: Database, document_id: string): Promise<string> {
  const r = await db.get<{ text: string }>("SELECT s.text FROM sentences s JOIN sections sec ON sec.id = s.section_id WHERE sec.document_id = ? AND s.block_type = 'prose' AND s.deleted_at IS NULL ORDER BY sec.idx, s.idx LIMIT 1", [document_id]);
  return r?.text ?? '';
}

export function docMinutes(d: Pick<DocumentRow, 'kind' | 'duration_ms' | 'word_count'>): number {
  return d.kind === 'episode' && d.duration_ms && d.duration_ms > 0
    ? Math.max(1, Math.round(Number(d.duration_ms) / 60_000))
    : Math.max(1, Math.round(Number(d.word_count) / WPM));
}

export interface PreloadedSummary { tags?: string[]; excerpt?: string; sections?: SectionMetaRow[] }

export async function toSummary(db: Database, d: DocumentRow, preloaded?: SectionMetaRow[] | PreloadedSummary): Promise<DocumentSummary> {
  const pre: PreloadedSummary = Array.isArray(preloaded) ? { sections: preloaded } : (preloaded ?? {});
  const tags = pre.tags ?? await documentTags(db, d.id);
  const minutes = docMinutes(d);
  const out: DocumentSummary = {
    id: d.id, kind: d.kind, genre: d.genre, title: d.title, author: d.author ?? undefined, source: sourceOf(d), source_type: d.source_type,
    source_url: (d.source_type === 'url' || d.source_type === 'podcast') && d.source_uri && /^https?:\/\//i.test(d.source_uri) ? d.source_uri : undefined,
    tags, minutes, level: d.difficulty_cefr ?? undefined, progress: Number(d.progress),
    status: d.status as DocumentSummary['status'], ai_status: d.ai_status as AiStatus, shelved: Number(d.shelved ?? 1) === 1,
    is_favorite: Number(d.is_favorite ?? 0) === 1,
    excerpt: pre.excerpt ?? await excerptOf(db, d.id), cover_path: d.cover_path ?? undefined, added_at: Number(d.created_at), opened_at: d.last_read_at != null ? Number(d.last_read_at) : undefined, finished_at: d.finished_at != null ? Number(d.finished_at) : undefined,
  };
  if (d.kind === 'book') {
    const secs = pre.sections ?? await listSectionsMeta(db, d.id);
    const cur = secs.find(s => s.id === d.last_section_id) ?? secs[0];
    out.book = { chapter: (cur?.idx ?? 0) + 1, chapters: secs.length, chapter_progress: Number(cur?.progress ?? 0) };
  }
  if (d.kind === 'episode') {
    out.episode = {
      ...(d.media_url ? { media_url: d.media_url } : {}),
      ...(d.media_path ? { media_path: d.media_path } : {}),
      ...(d.duration_ms != null ? { duration_ms: Number(d.duration_ms) } : {}),
      playback_ms: Number(d.playback_ms ?? 0),
      ...(d.transcript_source ? { transcript_source: d.transcript_source as TranscriptSource } : {}),
    };
  }
  return out;
}

const DOC_AI_TASKS = ['summary', 'advice', 'phrases', 'hard_sentences', 'glossary', 'characters', 'chapters', 'pre_vocab', 'spoken_expressions'] as const;
type DocAiTask = (typeof DOC_AI_TASKS)[number];
const DOC_AI_TASK_SET = new Set<string>(DOC_AI_TASKS);

export async function toDocument(db: Database, d: DocumentRow): Promise<Document> {
  const secRows = await listSectionsMeta(db, d.id);
  const base = await toSummary(db, d, secRows);
  const sections = secRows.map(s => ({ id: s.id, idx: s.idx, title: s.title, status: s.status, progress: Number(s.progress), word_count: Number(s.word_count), finished_at: s.finished_at != null ? Number(s.finished_at) : undefined }));
  const ai: Document['ai'] = {};
  const aiRows = await db.all<{ task: string; output: string; model: string; prompt_version: string; created_at: number }>(
    `SELECT task, output, model, prompt_version, created_at FROM ai_results
     WHERE scope = 'document' AND target_id = ? AND task IN (${DOC_AI_TASKS.map(() => '?').join(',')}) AND deleted_at IS NULL
     ORDER BY created_at DESC`,
    [d.id, ...DOC_AI_TASKS],
  );
  for (const r of aiRows) {
    if (!DOC_AI_TASK_SET.has(r.task) || ai[r.task as DocAiTask]) continue;
    ai[r.task as DocAiTask] = { task: r.task, output: j.parse(r.output, null), model: r.model, prompt_version: r.prompt_version, created_at: Number(r.created_at) };
  }
  return { ...base, sections, ai: Object.keys(ai).length ? ai : undefined };
}

function safeHost(uri: string): string { try { return new URL(uri).hostname.replace(/^www\./, ''); } catch { return uri; } }
/** 书架和阅读页显示的来源：网址显示域名，文件、图片显示原文件名，电台优先显示作者/节目名 */
function sourceOf(d: Pick<DocumentRow, 'source_type' | 'source_uri' | 'author'>): string {
  if (d.source_type === 'podcast') return d.author || (d.source_uri ? safeHost(d.source_uri) : '电台');
  if (d.source_type === 'audio') return d.source_uri || '本地音频';
  if (!d.source_uri) return sourceLabel(d.source_type);
  if (d.source_type === 'url') return safeHost(d.source_uri);
  if (d.source_type === 'file' || d.source_type === 'image') return d.source_uri;
  return sourceLabel(d.source_type);
}
export function sourceLabel(t: string): string { return { text: '粘贴的文字', file: '文件', image: '图片', sample: '内置示例', tibi_generated: 'Tibi 写的', podcast: '电台', audio: '本地音频' }[t] ?? t; }

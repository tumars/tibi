import { Type } from '@sinclair/typebox';
import { now } from '../../db/driver.js';
import { method, S, type Ctx, type MethodMap } from '../../rpc/define.js';
import { TibiError, type DocumentSummary, type Genre, type Kind } from '../../types.js';
import { recordUndo, registerUndo } from '../shared/undo.js';
import { ensureAnnotated, ensureEpisodeMedia, removeEpisodeMedia, runReanalyze, transcribeEpisode, type ImportInput } from './pipeline.js';
import { analyzeDocument, translateSection } from './analyze.js';
import { background, isRunning, startImport, type ImportOutcome } from './imports.js';
import { DOC_COLS, docMinutes, documentTags, documentTagsMap, excerptsMap, getDocument, listSections, sectionsMetaMap, setDocumentTags, toDocument, toSummary, type DocumentRow } from './repo.js';
import { finishSection, sectionContent, setProgress, softDeleteDocument } from './sections.js';
import { getSample, listSamples } from './samples.js';

import { checkUrlShape } from '../../web/url.js';

/** documents.* / sections.*（06 §3） */
export { checkUrlShape };

const sourceSchema = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()), generated: Type.Optional(Type.Boolean()) }),
  Type.Object({ type: Type.Literal('url'), url: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()) }),
  Type.Object({ type: Type.Literal('file'), path: Type.String({ minLength: 1 }) }),
  Type.Object({ type: Type.Literal('images'), paths: Type.Array(Type.String()) }),
  Type.Object({ type: Type.Literal('sample'), id: Type.String() }),
  Type.Object({ type: Type.Literal('podcast_item'), id: Type.String({ minLength: 1 }) }),
  Type.Object({ type: Type.Literal('podcast_episode'), feed_url: Type.String({ minLength: 1 }), guid: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()) }),
  Type.Object({ type: Type.Literal('audio'), path: Type.String({ minLength: 1 }), transcript_path: Type.Optional(Type.String()), title: Type.Optional(Type.String()) }),
]);
const hintsSchema = Type.Optional(Type.Object({ kind: Type.Optional(S.kind), genre: Type.Optional(S.genre), tags: Type.Optional(Type.Array(Type.String())) }));

export async function submitImport(ctx: Ctx, input: ImportInput): Promise<{ import_id: string; done: Promise<ImportOutcome> }> {
  if (input.source.type === 'url') {
    const c = checkUrlShape(input.source.url);
    if (!c.ok) throw new TibiError('invalid_source', '网址不对，或者是本机 / 局域网地址');
    input.source = { type: 'url', url: c.url!, ...(input.source.title?.trim() ? { title: input.source.title.trim() } : {}) };
  }
  if (input.source.type === 'podcast_episode') {
    const c = checkUrlShape(input.source.feed_url);
    if (!c.ok) throw new TibiError('invalid_source', '播客地址不对，或者是本机 / 局域网地址');
  }
  if (input.source.type === 'file' && !ctx.platform.isPathAllowed(input.source.path)) throw new TibiError('permission_denied', '这个文件没有经过选择或拖入');
  if (input.source.type === 'audio') {
    if (!ctx.platform.isPathAllowed(input.source.path)) throw new TibiError('permission_denied', '这个音频文件没有经过选择或拖入');
    if (input.source.transcript_path && !ctx.platform.isPathAllowed(input.source.transcript_path)) throw new TibiError('permission_denied', '字幕文件没有经过选择或拖入');
  }
  if (input.source.type === 'images') {
    for (const imgPath of input.source.paths) if (!ctx.platform.isPathAllowed(imgPath)) throw new TibiError('permission_denied', '有图片没有经过选择或拖入');
  }
  let title = '图片';
  if (input.source.type === 'url') title = checkUrlShape(input.source.url).host ?? '网页';
  else if (input.source.type === 'text') title = input.source.title || '粘贴的文字';
  else if (input.source.type === 'file') title = input.source.path.split(/[\\/]/).pop()!;
  else if (input.source.type === 'audio') title = input.source.title || input.source.path.split(/[\\/]/).pop()!;
  else if (input.source.type === 'sample') title = getSample(input.source.id)?.title ?? '示例';
  else if (input.source.type === 'podcast_item') {
    const row = await ctx.db.get<{ title: string }>('SELECT title FROM feed_items WHERE id = ?', [input.source.id]);
    title = row?.title ?? '电台单集';
  } else if (input.source.type === 'podcast_episode') {
    title = input.source.title?.trim() || '电台单集';
  }
  return startImport(ctx, input, title);
}

async function requireDoc(ctx: Ctx, id: string): Promise<DocumentRow> {
  const d = await getDocument(ctx.db, id);
  if (!d || d.deleted_at) throw new TibiError('not_found', '文章不在了');
  return d;
}

export interface ListOpts { kind?: Kind; genre?: Genre; tags?: string[]; q?: string; sort?: 'fit' | 'opened' | 'added' | 'progress' | 'minutes'; archived?: boolean; favorite?: boolean; status?: 'unread' | 'reading' | 'done'; cursor?: string; limit?: number; /** all：连从订阅/电台里直接读的（不在书架里）也算 */ shelf?: 'shelved' | 'all' }

export async function listDocuments(ctx: Ctx, opts: ListOpts): Promise<{ items: DocumentSummary[]; total: number; cursor?: string }> {
  const conds = ['d.deleted_at IS NULL', 'd.is_archived = ?']; const params: (string | number)[] = [opts.archived ? 1 : 0];
  if (opts.shelf !== 'all') conds.push('d.shelved = 1');
  if (opts.kind) { conds.push('d.kind = ?'); params.push(opts.kind); }
  if (opts.genre) { conds.push('d.genre = ?'); params.push(opts.genre); }
  if (opts.favorite !== undefined) { conds.push('d.is_favorite = ?'); params.push(opts.favorite ? 1 : 0); }
  if (opts.status === 'unread') conds.push('d.progress = 0 AND d.last_read_at IS NULL');
  if (opts.status === 'reading') conds.push('d.last_read_at IS NOT NULL AND d.finished_at IS NULL');
  if (opts.status === 'done') conds.push('d.finished_at IS NOT NULL');
  for (const tag of opts.tags ?? []) { conds.push('EXISTS (SELECT 1 FROM document_tags dt JOIN tags tg ON tg.id = dt.tag_id WHERE dt.document_id = d.id AND dt.deleted_at IS NULL AND tg.name = ? COLLATE NOCASE)'); params.push(tag); }
  if (opts.q) { conds.push("(d.title LIKE ? ESCAPE '\\' OR d.author LIKE ? ESCAPE '\\' OR d.source_uri LIKE ? ESCAPE '\\')"); const like = `%${opts.q.replace(/[\\%_]/g, m => `\\${m}`)}%`; params.push(like, like, like); }
  const where = conds.join(' AND ');
  const rows = await ctx.db.all<DocumentRow>(`SELECT ${DOC_COLS.split(', ').map(c => 'd.' + c).join(', ')} FROM documents d WHERE ${where}`, params);
  const sort = opts.sort ?? 'fit';
  rows.sort((a, b) => {
    if (sort === 'opened') return Number(b.last_read_at ?? 0) - Number(a.last_read_at ?? 0) || Number(b.created_at) - Number(a.created_at);
    if (sort === 'added') return Number(b.created_at) - Number(a.created_at);
    if (sort === 'progress') return Number(b.progress) - Number(a.progress);
    if (sort === 'minutes') return docMinutes(a) - docMinutes(b);
    // fit：读到一半的靠前（最近读的在前），读完的放最后，其余新加的在前
    const ga = a.finished_at ? 2 : Number(a.progress) > 0 ? 0 : 1, gb = b.finished_at ? 2 : Number(b.progress) > 0 ? 0 : 1;
    return ga - gb || (ga === 0 ? Number(b.last_read_at ?? 0) - Number(a.last_read_at ?? 0) : Number(b.created_at) - Number(a.created_at));
  });
  const limit = opts.limit ?? 50; const offset = opts.cursor ? Number(opts.cursor) || 0 : 0;
  const page = rows.slice(offset, offset + limit);
  if (ctx.platform.mediaExists) {
    const staleIds: string[] = [];
    await Promise.all(page.map(async (d, idx) => {
      if (d.kind === 'episode' && d.media_path && !(await ctx.platform.mediaExists!(d.media_path))) {
        staleIds.push(d.id);
        page[idx] = { ...d, media_path: null };
      }
    }));
    if (staleIds.length) {
      const t = now();
      for (const sid of staleIds) await ctx.db.run('UPDATE documents SET media_path = NULL, updated_at = ? WHERE id = ?', [t, sid]);
    }
  }
  const ids = page.map(d => d.id);
  const bookIds = page.filter(d => d.kind === 'book').map(d => d.id);
  const [tagsByDoc, excerptsByDoc, secsByBook] = await Promise.all([
    documentTagsMap(ctx.db, ids),
    excerptsMap(ctx.db, ids),
    sectionsMetaMap(ctx.db, bookIds),
  ]);
  const items = await Promise.all(page.map(d => toSummary(ctx.db, d, {
    tags: tagsByDoc.get(d.id) ?? [],
    excerpt: excerptsByDoc.get(d.id) ?? '',
    ...(d.kind === 'book' ? { sections: secsByBook.get(d.id) ?? [] } : {}),
  })));
  return { items, total: rows.length, cursor: offset + page.length < rows.length ? String(offset + page.length) : undefined };
}

export const documentsMethods: MethodMap = {
  'documents.import': method(Type.Object({ source: sourceSchema, hints: hintsSchema, origin: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('deeplink')])), shelve: Type.Optional(Type.Boolean()), favorite: Type.Optional(Type.Boolean()), download: Type.Optional(Type.Boolean()), mark_seen: Type.Optional(Type.Boolean()) }), async (p, ctx) => ({ import_id: (await submitImport(ctx, p as ImportInput)).import_id }), '在后台导入，立即返回 import_id；进度走 import.progress，结束走 import.done。shelve: false 是从订阅里直接读，不进书架；download: true 同时下载单集音频；favorite: true 直接标为收藏'),
  'documents.samples': method(Type.Object({}), async (_p, ctx) => listSamples(ctx.db), '内置示例（随应用打包，带预生成的总结与语境释义）；导入过的带 document_id'),
  'documents.checkUrl': method(Type.Object({ url: Type.String() }), async p => checkUrlShape(p.url), '按 §1 校验网址，不抓内容'),
  'documents.list': method(Type.Object({ kind: Type.Optional(S.kind), genre: Type.Optional(S.genre), tags: Type.Optional(Type.Array(Type.String())), q: Type.Optional(Type.String()), sort: Type.Optional(Type.Union(['fit', 'opened', 'added', 'progress', 'minutes'].map(s => Type.Literal(s)))), archived: Type.Optional(Type.Boolean()), favorite: Type.Optional(Type.Boolean()), shelf: Type.Optional(Type.Union([Type.Literal('shelved'), Type.Literal('all')])), status: Type.Optional(Type.Union(['unread', 'reading', 'done'].map(s => Type.Literal(s)))), ...S.page }), async (p, ctx) => listDocuments(ctx, p as ListOpts), '书架与收藏列表'),
  'documents.get': method(Type.Object({ id: S.id }), async (p, ctx) => {
    let d = await requireDoc(ctx, p.id);
    if (d.kind === 'episode' && d.media_path && ctx.platform.mediaExists && !(await ctx.platform.mediaExists(d.media_path))) {
      await ctx.db.run('UPDATE documents SET media_path = NULL, updated_at = ? WHERE id = ?', [now(), d.id]);
      d = { ...d, media_path: null };
      ctx.events.emit('data.changed', { table: 'feed_items' });
    }
    return toDocument(ctx.db, d);
  }, '含章节列表与文档级 AI 结果'),
  'documents.update': method(Type.Object({ id: S.id, patch: Type.Object({ title: Type.Optional(Type.String({ minLength: 1 })), genre: Type.Optional(S.genre), tags: Type.Optional(Type.Array(Type.String())), is_favorite: Type.Optional(Type.Boolean()), is_archived: Type.Optional(Type.Boolean()), shelved: Type.Optional(Type.Boolean()) }) }), async (p, ctx) => {
    const d = await requireDoc(ctx, p.id); const t = now();
    const prevTags = p.patch.tags ? await documentTags(ctx.db, p.id) : undefined;
    await ctx.db.transaction(async tx => {
      if (p.patch.title !== undefined) await tx.run('UPDATE documents SET title = ?, updated_at = ? WHERE id = ?', [p.patch.title, t, p.id]);
      if (p.patch.genre !== undefined && p.patch.genre !== d.genre) {
        await tx.run('UPDATE documents SET genre = ?, updated_at = ? WHERE id = ?', [p.patch.genre, t, p.id]);
        // 改类型后相关 AI 结果失效（01 §2）
        await tx.run("UPDATE ai_results SET deleted_at = ?, updated_at = ? WHERE scope = 'document' AND target_id = ? AND deleted_at IS NULL", [t, t, p.id]);
        await tx.run("UPDATE documents SET ai_status = CASE WHEN ai_status = 'none' THEN 'none' ELSE 'deferred' END WHERE id = ?", [p.id]);
      }
      if (p.patch.is_favorite !== undefined) await tx.run('UPDATE documents SET is_favorite = ?, updated_at = ? WHERE id = ?', [p.patch.is_favorite ? 1 : 0, t, p.id]);
      if (p.patch.is_archived !== undefined) await tx.run('UPDATE documents SET is_archived = ?, updated_at = ? WHERE id = ?', [p.patch.is_archived ? 1 : 0, t, p.id]);
      if (p.patch.shelved !== undefined) await tx.run('UPDATE documents SET shelved = ?, updated_at = ? WHERE id = ?', [p.patch.shelved ? 1 : 0, t, p.id]);
      if (p.patch.tags) await setDocumentTags(tx, p.id, p.patch.tags, { source: 'user', replace: true });
    });
    const undo = await recordUndo(ctx.db, ctx, { tool: 'documents.update', args: p, undo_payload: { id: p.id, prev: { title: d.title, genre: d.genre, is_favorite: d.is_favorite, is_archived: d.is_archived, shelved: d.shelved, tags: prevTags } } });
    ctx.events.emit('data.changed', { table: 'documents', ids: [p.id] });
    if (d.kind === 'episode' && (p.patch.is_favorite !== undefined || p.patch.shelved !== undefined)) {
      ctx.events.emit('data.changed', { table: 'feed_items' });
    }
    return { ...await toDocument(ctx.db, (await getDocument(ctx.db, p.id))!), undo };
  }, '改 genre 会让相关 ai_results 失效；shelved：放进 / 移出书架'),
  'documents.delete': method(Type.Object({ id: S.id }), async (p, ctx) => softDeleteDocument(ctx, p.id), '软删，可撤销'),
  'documents.reanalyze': method(Type.Object({ id: S.id, ai: Type.Optional(Type.Boolean()) }), async (p, ctx) => {
    const d = await requireDoc(ctx, p.id);
    background(`reanalyze:${d.id}`, async () => { await runReanalyze(ctx, { document_id: p.id, ai: p.ai }); });
    return { ok: true as const };
  }, '按当前词库重新标注（后台做，完成后 data.changed(documents)）'),
  'documents.export': method(Type.Object({ id: S.id, format: Type.Literal('markdown') }), async (p, ctx) => {
    const d = await requireDoc(ctx, p.id);
    const secs = await listSections(ctx.db, p.id);
    const parts = [`# ${d.title}`, ''];
    if (d.author) parts.push(`作者：${d.author}`, '');
    if (d.source_uri) parts.push(`来源：${d.source_uri}`, '');
    for (const s of secs) { if (secs.length > 1 && s.title) parts.push(`## ${s.title}`, ''); parts.push(s.content_md, ''); }
    // M0：返回内容而不是写文件（写文件要经壳），path 字段先放内容
    return { path: '', markdown: parts.join('\n') };
  }, 'M0 先返回 markdown 文本，写文件经壳再做'),

  'sections.get': method(Type.Object({ id: S.id, with: Type.Optional(Type.Array(Type.Union([Type.Literal('translations'), Type.Literal('ai')]))) }), async (p, ctx) => { await ensureAnnotated(ctx, p.id); return sectionContent(ctx.db, p.id, { translations: p.with?.includes('translations'), ai: p.with?.includes('ai'), dict: ctx.dict }); }, '阅读器一次取齐；书的后面几章第一次打开时现标注（按章懒处理）'),
  'sections.progress': method(Type.Object({ id: S.id, sentence_id: S.id, progress: Type.Number({ minimum: 0, maximum: 1 }) }), async (p, ctx) => { await setProgress(ctx.db, p.id, p.sentence_id, p.progress); return { ok: true as const }; }, '阅读位置'),
  'sections.finish': method(Type.Object({ id: S.id }), async (p, ctx) => finishSection(ctx, p.id), '读完：只记进度，不改词的状态'),
  'sections.translate': method(Type.Object({ id: S.id, sentence_ids: Type.Optional(Type.Array(S.id)) }), async (p, ctx) => {
    const sec = await ctx.db.get<{ document_id: string; title: string }>('SELECT document_id, title FROM sections WHERE id = ? AND deleted_at IS NULL', [p.id]); if (!sec) throw new TibiError('not_found', '找不到这一章');
    if (!ctx.ai) throw new TibiError('model_unavailable', '还没有连接模型');
    background(`translate:${p.id}`, () => translateSection(ctx, p.id, p.sentence_ids));
    return { ok: true as const };
  }, '整章（或指定句子）译成中文，在后台做；只补缺失句子；开始、每批、完成或失败时 data.changed(sentences)，sections.get 带进度和失败原因'),
  'documents.analyze': method(Type.Object({ id: S.id }), async (p, ctx) => {
    const d = await requireDoc(ctx, p.id);
    if (d.source_type === 'sample') throw new TibiError('conflict', '内置示例已经带了总结');
    await queueAnalysis(ctx, d.id);
    return { ok: true as const };
  }, '（重新）生成总结、短语、长难句（电台单集为导听、章节、听前词与口语表达），在后台做，完成后 data.changed(documents)'),
  'documents.playback': method(Type.Object({ id: S.id, playback_ms: Type.Integer({ minimum: 0 }), duration_ms: Type.Optional(Type.Integer({ minimum: 0 })) }), async (p, ctx) => {
    const d = await requireDoc(ctx, p.id);
    const t = now();
    const dur = p.duration_ms && p.duration_ms > 0 ? p.duration_ms : (d.duration_ms ? Number(d.duration_ms) : 0);
    const prog = dur > 0 ? Math.min(1, Math.max(0, p.playback_ms / dur)) : Number(d.progress);
    await ctx.db.run(
      'UPDATE documents SET playback_ms = ?, duration_ms = COALESCE(?, duration_ms), progress = CASE WHEN ? > progress THEN ? ELSE progress END, last_read_at = ?, updated_at = ? WHERE id = ?',
      [p.playback_ms, p.duration_ms && p.duration_ms > 0 ? p.duration_ms : null, prog, prog, t, t, p.id],
    );
    return { ok: true as const };
  }, '静默保存电台单集播放进度（不写撤销记录，供跨设备续播）'),
  'documents.ensureMedia': method(Type.Object({ id: S.id, force: Type.Optional(Type.Boolean()) }), async (p, ctx) => {
    await requireDoc(ctx, p.id);
    return ensureEpisodeMedia(ctx, p.id, { force: p.force });
  }, '确保电台单集音频已下载到本机，供离线播放或本地离线转写使用'),
  'documents.removeMedia': method(Type.Object({ id: S.id }), async (p, ctx) => {
    await requireDoc(ctx, p.id);
    return removeEpisodeMedia(ctx, p.id);
  }, '删除单个电台单集的本机音频缓存（保留逐字稿、收藏与学习记录）'),
  'documents.transcribe': method(Type.Object({
    id: S.id,
    transcript_path: Type.Optional(Type.String({ minLength: 1 })),
    segments: Type.Optional(Type.Array(Type.Object({
      text: Type.String(),
      start_ms: Type.Number({ minimum: 0 }),
      end_ms: Type.Number({ minimum: 0 }),
      speaker: Type.Optional(Type.String()),
    }))),
    duration_ms: Type.Optional(Type.Integer({ minimum: 0 })),
    transcript_source: Type.Optional(Type.Union([Type.Literal('local_asr'), Type.Literal('cloud_asr'), Type.Literal('manual')])),
  }), async (p, ctx) => {
    await requireDoc(ctx, p.id);
    return transcribeEpisode(ctx, {
      document_id: p.id,
      transcript_path: p.transcript_path,
      segments: p.segments,
      duration_ms: p.duration_ms,
      transcript_source: p.transcript_source,
    });
  }, '对已有电台单集运行云端 ASR 转写、写入本地离线转写结果，或导入本地 .vtt/.srt 字幕文件'),
};

async function queueAnalysis(ctx: Ctx, document_id: string): Promise<boolean> {
  if (isRunning(`analyze:${document_id}`)) return false;
  await ctx.db.run("UPDATE documents SET ai_status = 'running', updated_at = ? WHERE id = ?", [now(), document_id]);
  ctx.events.emit('data.changed', { table: 'documents', ids: [document_id] });
  return background(`analyze:${document_id}`, () => analyzeDocument(ctx, document_id));
}

registerUndo<{ id: string; prev: { title: string; genre: string; is_favorite: number; is_archived: number; shelved?: number; tags?: string[] } }>('documents.update', async (p, ctx) => {
  const t = now();
  await ctx.db.run('UPDATE documents SET title = ?, genre = ?, is_favorite = ?, is_archived = ?, shelved = ?, updated_at = ? WHERE id = ?', [p.prev.title, p.prev.genre, p.prev.is_favorite, p.prev.is_archived, p.prev.shelved ?? 1, t, p.id]);
  if (p.prev.tags) await setDocumentTags(ctx.db, p.id, p.prev.tags, { replace: true });
  ctx.events.emit('data.changed', { table: 'documents', ids: [p.id] });
  ctx.events.emit('data.changed', { table: 'feed_items' });
});

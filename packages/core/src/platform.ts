import type { SyncBackend } from './sync/backend.js';

/**
 * 运行时能力（Core 不自己做的事）：抓网页、抽正文、读密钥、读文件。
 * 桌面由 core-node 实现（undici fetch + Readability），手机由各自的运行时实现；测试用假的。
 */

export interface FetchedPage { status: number; final_url: string; content_type: string; body: string; /** 条件请求用的响应头（订阅刷新） */ headers?: { etag?: string; last_modified?: string } }
export interface ReadableArticle { title: string; /** 站点名（og:site_name），用来去掉标题里的站点后缀 */ site_name?: string; /** 页面第一个 h1 */ h1?: string; byline?: string; excerpt?: string; lang?: string; /** 清洗后的正文 Markdown（代码块保留围栏） */ markdown: string; images: string[]; published_at?: number }

/** 文件抽取的结果（EPUB / PDF / DOCX → Markdown，M4） */
export interface ExtractedFile { title?: string; author?: string; markdown: string; kind: 'article' | 'book'; needs_ocr?: boolean; pages?: number }

/** 音频转写结果的一条片段（带时间戳，17 §5.3） */
export interface TimedSegment { text: string; start_ms: number; end_ms: number; speaker?: string }

/** 云端 / 本地 ASR 引擎配置 */
export interface AsrConfig {
  protocol: string;      // 'siliconflow_asr' | 'groq_whisper' | 'openai_whisper' | 'deepgram'
  base_url?: string;
  model: string;
  api_key: string;
  language?: string;
}

export interface MediaCacheStats { bytes: number; files: number; max_bytes: number }

export interface Platform {
  /** 抓取网页；只在 Core 校验过 URL 之后调用。重定向每跳由实现方重查。post：调带密钥的接口，不跟随重定向（密钥不能带去别的地址） */
  fetchUrl(url: string, opts?: { signal?: AbortSignal; timeout_ms?: number; post?: { headers: Record<string, string>; body: string }; /** GET 也带的请求头（订阅的 If-None-Match / If-Modified-Since、accept） */ headers?: Record<string, string> }): Promise<FetchedPage>;
  /** 可读性算法抽正文并转成 Markdown */
  extractReadable(html: string, url: string): Promise<ReadableArticle>;
  /** HTML 片段 → Markdown（订阅源里带的全文）；Core 不碰 DOM，由运行时给解析器 */
  htmlToMarkdown?(html: string, baseUrl: string): string;
  /** EPUB / PDF / DOCX 抽成 Markdown（path 已由壳登记）；没有时只支持 txt / md */
  extractFile?(path: string): Promise<ExtractedFile>;
  /** OCR（M4，D4：本地 Tesseract）：图片或扫描版 PDF → 文字；没有时导入图片 / 扫描版会失败并提示 */
  ocr?(input: { images?: string[]; pdf?: string }, opts?: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<{ text: string; pages: number; confidence: number }>;
  /**
   * 存文档用的图片（EPUB 插图）到正文外面（应用数据目录的 assets/<key>/<name>），返回正文里 `![alt](地址)` 用的地址 `asset:<key>/<name>`，
   * 界面按应用数据目录换成能显示的网址。key 是一本书一个（按文件内容取），name 只含 [\w.-]。没有时导入的书不带图片
   */
  saveAsset?(key: string, name: string, data: Uint8Array): Promise<string>;
  /** saveAsset 存下的目录（一个 key 一个）和最后改动时间；启动时据此清掉没有文档再用的（pruneAssets） */
  listAssets?(): Promise<{ key: string; modified_at: number }[]>;
  /** 删掉一个 key 的整个目录 */
  removeAssets?(key: string): Promise<void>;
  /** 下载远程电台音频到本地 media/podcasts/<key>.<ext>（含 SSRF 校验、大小上限、进度回调） */
  downloadMedia?(url: string, key: string, opts?: { maxBytes?: number; signal?: AbortSignal; onProgress?: (loaded: number, total?: number) => void }): Promise<{ path: string; bytes: number; mime: string }>;
  /** 复制本地音频文件进 media/podcasts/<key>.<ext>（导入本地音频用） */
  copyMedia?(srcPath: string, key: string): Promise<{ path: string; bytes: number; mime: string }>;
  /** 语音转文字（云端 BYOK ASR / 本地 ASR），返回带句级时间戳的片段 */
  transcribeAudio?(input: { path?: string; url?: string; mime?: string }, opts: { config: AsrConfig; signal?: AbortSignal; onProgress?: (label: string) => void }): Promise<{ segments: TimedSegment[]; duration_ms?: number; engine: string }>;
  /** 测试云端 ASR 连接是否可用 */
  testAsr?(config: AsrConfig): Promise<{ ok: boolean; latency_ms?: number; error?: string }>;
  /** 本地电台音频缓存统计、存在检查、单文件删除、LRU 清理与一键清空（支持保护已收藏路径） */
  mediaExists?(path: string): Promise<boolean>;
  removeMedia?(path: string): Promise<boolean>;
  mediaCacheInfo?(maxBytes?: number): Promise<MediaCacheStats>;
  pruneMediaCache?(maxBytes: number, opts?: { protectedPaths?: Iterable<string> }): Promise<{ freed_bytes: number; removed_paths: string[] }>;
  clearMediaCache?(opts?: { protectedPaths?: Iterable<string> }): Promise<{ freed_bytes: number; removed_paths: string[]; kept_files?: number; kept_bytes?: number }>;
  /** 读本地文件（path 已由壳登记）；手机上是沙盒内路径 */
  readFile?(path: string): Promise<Uint8Array>;
  /** 密钥：经壳按需取，只留内存（05 §8） */
  getSecret(ref: string): Promise<string | undefined>;
  /** 应用版本、平台 */
  info(): { app_version: string; platform: 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'web' | 'test'; db_path: string };
  /** 是否在线（界面可提前知道 AI 跑不了） */
  isOnline(): boolean;
  /** 文件路径白名单（06 §1）：只认 pick_file 所选或拖入后由壳登记的路径 */
  registerPaths(paths: string[]): void;
  isPathAllowed(path: string): boolean;
  /** 备份目录（app.db 旁边的 backups/）；Core 用 VACUUM INTO 写文件，这里只管列出和删除。没有文件系统的运行时不提供 */
  backups?: BackupStore;
  /** 同步用的文件夹（08 §8）：iCloud Drive 的应用容器（macOS / iOS），或用户选的本地文件夹（Dropbox、OneDrive、NAS 挂载等）。WebDAV 由 Core 自己连 */
  syncFolder?(o: { kind: 'icloud' } | { kind: 'folder'; path: string }): Promise<SyncBackend>;
  /** 设备名（同步的设备列表里显示），如"孟的 MacBook Pro" */
  deviceName?(): string;
}

export interface BackupFile { name: string; path: string; size: number; created_at: number }
export interface BackupStore {
  /** 新备份文件的完整路径（文件名由 Core 给，如 tibi-20261031-1705-auto.db） */
  pathFor(name: string): string;
  list(): Promise<BackupFile[]>;
  remove(path: string): Promise<void>;
}

/** 测试与 dev 用的空实现 */
export function fakePlatform(overrides: Partial<Platform> = {}): Platform {
  return {
    async fetchUrl() { throw new Error('fakePlatform.fetchUrl 未实现'); },
    async extractReadable() { throw new Error('fakePlatform.extractReadable 未实现'); },
    async getSecret() { return undefined; },
    info: () => ({ app_version: '0.0.0-test', platform: 'test', db_path: ':memory:' }),
    isOnline: () => false,
    registerPaths() {},
    isPathAllowed: () => true,
    ...overrides,
  };
}

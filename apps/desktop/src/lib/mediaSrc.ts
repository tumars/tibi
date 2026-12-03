import { isTauri, isWeb } from '../rpc/client';
import { resolveTauriDataUrl, useTauriDataEnvReady } from './tauriAsset';

/**
 * 电台本地音频路径解析（同 imageSrc.ts 约定）：
 * - `media:podcasts/<file>`：Tauri 下用 convertFileSrc 读 $APPDATA/media/podcasts/<file>；
 *   浏览器开发模式（pnpm core:dev）经 http://127.0.0.1:3456/media/podcasts/<file> 带 Range 播放。
 * - `http(s)://...`：原样流式播放。
 */
let devMediaUrl: ((rel: string) => string) | undefined;
if (!isTauri() && !isWeb()) {
  // 浏览器开发桥（ws://127.0.0.1:3456?token=... → http://127.0.0.1:3456/media/...）
  const ws = (import.meta.env.VITE_CORE_WS as string | undefined) || 'ws://127.0.0.1:3456';
  try {
    const u = new URL(ws);
    const proto = u.protocol === 'wss:' ? 'https:' : 'http:';
    const basePath = u.pathname.replace(/\/+$/, '');
    devMediaUrl = rel => `${proto}//${u.host}${basePath}/media/${rel}`;
  } catch {
    const httpBase = ws.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/[?#].*$/, '').replace(/\/+$/, '');
    devMediaUrl = rel => `${httpBase}/media/${rel}`;
  }
}

const mediaUrl = (rel: string): string | undefined => {
  if (isTauri()) return resolveTauriDataUrl('media', rel);
  return devMediaUrl?.(rel);
};

export function useMediaSrcReady(): boolean {
  const tauriReady = useTauriDataEnvReady();
  return isTauri() ? tauriReady : !!devMediaUrl;
}

/** 优先用本地缓存音频，没有或未就绪时退回远程流式地址 */
export function resolveMediaSrc(mediaPath?: string, mediaUrlFallback?: string): string | undefined {
  if (mediaPath) {
    if (mediaPath.startsWith('media:')) {
      const rel = mediaPath.slice('media:'.length);
      if (/^podcasts\/[\w-][\w.-]*$/.test(rel)) {
        const resolved = mediaUrl(rel);
        if (resolved) return resolved;
      }
    } else if (/^https?:\/\//i.test(mediaPath)) {
      return mediaPath;
    }
  }
  if (mediaUrlFallback && /^https?:\/\//i.test(mediaUrlFallback)) return mediaUrlFallback;
  return undefined;
}

/** 毫秒 → MM:SS 或 H:MM:SS */
export function fmtClock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

import { useSyncExternalStore } from 'react';
import { isTauri } from '../rpc/client';

interface TauriDataEnv {
  dir: string;
  sep: string;
  convertFileSrc: (path: string) => string;
}

let env: TauriDataEnv | undefined;
let loading: Promise<TauriDataEnv | undefined> | undefined;
const listeners = new Set<() => void>();

function ensureTauriDataEnv() {
  if (!isTauri() || loading) return;
  loading = Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/path')])
    .then(async ([core, path]) => {
      const dir = (await path.appDataDir()).replace(/[\\/]+$/, '');
      env = { dir, sep: path.sep(), convertFileSrc: core.convertFileSrc };
      for (const l of listeners) l();
      return env;
    })
    .catch(() => undefined);
}

/** 构造 $APPDATA/<subdir>/... 的 Tauri asset:// 解析器（多模块共享同一次 appDataDir 异步查询） */
export function resolveTauriDataUrl(subdir: string, rel: string): string | undefined {
  if (!env) { ensureTauriDataEnv(); return undefined; }
  return env.convertFileSrc([env.dir, subdir, ...rel.split('/')].join(env.sep));
}

export function isTauriDataEnvReady(): boolean {
  if (!env) ensureTauriDataEnv();
  return !!env;
}

export function useTauriDataEnvReady(): boolean {
  ensureTauriDataEnv();
  return useSyncExternalStore(
    l => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => !!env,
  );
}

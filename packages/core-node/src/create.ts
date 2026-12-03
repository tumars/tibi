import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assembleCore, type Core, type KernelOptions } from '@tibi/core';
import { SqliteDict } from './dict.js';
import { PiEngine } from './engine-pi.js';
import { disposeOcr } from './ocr.js';
import { nodePlatform } from './platform.js';
import { openAppDb, openDictDb } from './sqlite.js';
import { isBun, openAppDbBun, openDictDbBun } from './sqlite-bun.js';

export type NodeCore = Core & { dispose(): Promise<void> };

/** 组装桌面端的 Core：按运行时选 SQLite 驱动，接上词典、平台，再交给 assembleCore 挂内核与各领域模块 */
export async function createCore(opts: { dbPath: string; dictPath?: string; version: string; getSecret?: (ref: string) => Promise<string | undefined>; resolveModel?: KernelOptions['resolveModel'] }): Promise<NodeCore> {
  const db = await (isBun() ? openAppDbBun(opts.dbPath, { seedProfile: true }) : openAppDb(opts.dbPath, { seedProfile: true }));
  const dictDb = await (isBun() ? openDictDbBun(opts.dictPath) : openDictDb(opts.dictPath));
  const platform = nodePlatform({
    app_version: opts.version, db_path: opts.dbPath,
    getSecret: opts.getSecret ?? (async ref => process.env[`TIBI_SECRET_${ref.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]),
  });
  // agent 引擎（10 §3）：pi 的工作目录是 app.db 旁边的一个空文件夹（内存模式落到系统临时目录），不碰 ~/.pi
  const workDir = opts.dbPath === ':memory:' ? join(tmpdir(), 'tibi-agent') : join(dirname(opts.dbPath), 'agent');
  const engine = new PiEngine({ workDir });
  const { core } = await assembleCore({ db, dict: dictDb ? new SqliteDict(dictDb) : undefined, platform, resolveModel: opts.resolveModel, device: 'desktop', engine });
  let disposed = false;
  return Object.assign(core, {
    async dispose() {
      if (disposed) return;
      disposed = true;
      engine.dispose();
      await disposeOcr().catch(() => undefined);
      await dictDb?.close().catch(() => undefined);
      await db.close().catch(() => undefined);
    },
  });
}

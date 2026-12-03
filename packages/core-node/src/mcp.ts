import { randomBytes, createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Core } from '@tibi/core';

/**
 * MCP（06 §6，M5）的进程两端：
 * 1. Core 进程里的本地 socket（Unix socket / Windows 命名管道），每行一条 JSON：{ id, token, method: 'tools' | 'call', params }；
 *    令牌是 app.db 旁边的 mcp.token（只有本用户能读，T24）；真正的开关、读写白名单在 Core 的 mcp.* 方法里判。
 * 2. `tibi-core --mcp`：外部 AI 工具以 stdio 启动的 MCP Server，自己不开数据库，只把 tools/list、tools/call 转给运行中的 Tibi。
 */
function mcpSocketPath(dataDir: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\tibi-mcp-${createHash('sha1').update(dataDir).digest('hex').slice(0, 12)}`;
  return join(dataDir, 'mcp.sock');
}
const tokenPath = (dataDir: string) => join(dataDir, 'mcp.token');

/** Tauri 的 app_data_dir（identifier = app.tibi） */
export function defaultDataDir(): string {
  if (process.env.TIBI_DATA_DIR) return process.env.TIBI_DATA_DIR;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'app.tibi');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'app.tibi');
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'app.tibi');
}

function ensureToken(dataDir: string): string {
  const p = tokenPath(dataDir);
  if (existsSync(p)) { const t = readFileSync(p, 'utf8').trim(); if (t.length >= 32) return t; }
  const t = randomBytes(32).toString('hex');
  writeFileSync(p, t, { mode: 0o600 }); try { chmodSync(p, 0o600); } catch { /* Windows */ }
  return t;
}

function probeSocket(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const s = createConnection(path);
    const done = (alive: boolean) => { clearTimeout(timer); s.removeAllListeners(); s.destroy(); resolve(alive); };
    const timer = setTimeout(() => done(false), 300);
    timer.unref?.();
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export function startMcpSocket(core: Core, dataDir: string): Server {
  const token = ensureToken(dataDir);
  const path = mcpSocketPath(dataDir);
  let owned = false;
  let closed = false;
  const server = createServer((sock: Socket) => {
    const rl = createInterface({ input: sock });
    rl.on('line', async line => {
      let req: { id?: unknown; token?: string; method?: string; params?: unknown };
      try { req = JSON.parse(line); } catch { return; }
      const reply = (o: object) => { if (!sock.destroyed) sock.write(JSON.stringify({ id: req.id, ...o }) + '\n'); };
      if (req.token !== token) return reply({ error: { code: 'permission_denied', message: '令牌不对' } });
      try {
        const result = req.method === 'tools' ? await core.call('mcp.tools', {}, { origin: 'mcp' })
          : req.method === 'call' ? await core.call('mcp.call', req.params, { origin: 'mcp' })
          : (() => { throw Object.assign(new Error('未知方法'), { code: 'invalid_params' }); })();
        reply({ result });
      } catch (e) { reply({ error: { code: (e as { code?: string }).code ?? 'internal', message: e instanceof Error ? e.message : String(e) } }); }
    });
    sock.on('error', () => undefined);
  });
  server.on('error', e => console.error('[tibi-core] MCP socket 启动失败', e));
  server.on('close', () => {
    closed = true;
    if (owned && process.platform !== 'win32' && existsSync(path)) { try { unlinkSync(path); } catch { /* 忽略 */ } }
  });
  const startListen = () => {
    if (closed) return;
    server.listen(path, () => {
      owned = true;
      if (process.platform !== 'win32') { try { chmodSync(path, 0o600); } catch { /* 忽略 */ } }
    });
  };
  if (process.platform !== 'win32' && existsSync(path)) {
    // 探测是否已有活跃实例监听；仅清理僵尸 socket，避免劫持运行中的实例
    void probeSocket(path).then(alive => {
      if (closed) return;
      if (alive) { console.error('[tibi-core] MCP socket 已被其他运行中的实例占用，跳过监听'); return; }
      try { unlinkSync(path); } catch { /* 忽略 */ }
      startListen();
    });
  } else {
    startListen();
  }
  return server;
}

/* ---------- tibi-core --mcp：stdio MCP Server，转发给运行中的 Tibi ---------- */
class SocketClient {
  private sock?: Socket;
  private connecting?: Promise<Socket>;
  private seq = 0;
  private waiting = new Map<number, (r: { result?: unknown; error?: { code: string; message: string } }) => void>();
  private token = '';
  constructor(private readonly path: string, private readonly readToken: () => string) {
    this.token = readToken();
  }
  private connect(): Promise<Socket> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve(this.sock);
    if (this.connecting) return this.connecting;
    const p = new Promise<Socket>((resolve, reject) => {
      let connected = false;
      const s = createConnection(this.path, () => { connected = true; this.sock = s; resolve(s); });
      s.on('error', err => { if (!connected) reject(err); });
      createInterface({ input: s }).on('line', l => { try { const m = JSON.parse(l); this.waiting.get(m.id)?.(m); this.waiting.delete(m.id); } catch { /* 坏行 */ } });
      s.on('close', () => {
        if (this.sock === s) this.sock = undefined;
        for (const w of this.waiting.values()) w({ error: { code: 'offline', message: 'Tibi 关掉了' } });
        this.waiting.clear();
      });
    }).finally(() => { if (this.connecting === p) this.connecting = undefined; });
    this.connecting = p;
    return p;
  }
  private sendOnce(sock: Socket, method: 'tools' | 'call', params?: unknown) {
    const id = ++this.seq;
    return new Promise<{ result?: unknown; error?: { code: string; message: string } }>(res => {
      const timer = setTimeout(() => {
        if (this.waiting.delete(id)) res({ error: { code: 'offline', message: 'Tibi 响应超时' } });
      }, 6 * 60_000);
      timer.unref?.();
      this.waiting.set(id, r => { clearTimeout(timer); res(r); });
      sock.write(JSON.stringify({ id, token: this.token, method, params }) + '\n');
    });
  }
  async request(method: 'tools' | 'call', params?: unknown) {
    if (!this.token) this.token = this.readToken();
    const sock = await this.connect().catch(() => { throw new Error('Tibi 没有在运行。先打开 Tibi 桌面应用，并在 设置 → 高级 → 其他 AI 工具 里打开 MCP'); });
    let r = await this.sendOnce(sock, method, params);
    if (r.error?.code === 'permission_denied') {
      const fresh = this.readToken();
      if (fresh && fresh !== this.token) { this.token = fresh; r = await this.sendOnce(sock, method, params); }
    }
    return r;
  }
  close() {
    try { this.sock?.destroy(); } catch { /* ignore */ }
    this.sock = undefined;
  }
}

export async function runMcpStdio(dataDir: string, version: string) {
  const tp = tokenPath(dataDir);
  const readToken = () => (existsSync(tp) ? readFileSync(tp, 'utf8').trim() : '');
  const client = new SocketClient(mcpSocketPath(dataDir), readToken);
  let clientName = '外部工具';
  const out = (o: object): void => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); };
  const rl = createInterface({ input: process.stdin });
  const inFlight = new Set<Promise<void>>();
  rl.on('close', () => {
    void Promise.allSettled([...inFlight]).finally(() => { client.close(); process.exit(0); });
  });
  rl.on('line', line => {
    const task = (async () => {
      let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === undefined) return;   // 通知（notifications/initialized 等）不回
      try {
        if (msg.method === 'initialize') {
          clientName = String((msg.params?.clientInfo as { name?: string } | undefined)?.name ?? clientName);
          return out({ id: msg.id, result: { protocolVersion: (msg.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tibi', version }, instructions: 'Tibi 是本地的 AI 英语阅读工具。先调 get_context 看用户正在读什么、学习快照；写操作会请用户在 Tibi 里确认。' } });
        }
        if (msg.method === 'ping') return out({ id: msg.id, result: {} });
        if (msg.method === 'tools/list') {
          const r = await client.request('tools');
          if (r.error) throw new Error(r.error.message);
          return out({ id: msg.id, result: { tools: (r.result as { name: string; description: string; inputSchema: unknown }[]).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
        }
        if (msg.method === 'tools/call') {
          const r = await client.request('call', { name: msg.params?.name, args: msg.params?.arguments ?? {}, client: clientName });
          if (r.error) return out({ id: msg.id, result: { isError: true, content: [{ type: 'text', text: r.error.message }] } });
          return out({ id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(r.result ?? null, null, 2) }] } });
        }
        out({ id: msg.id, error: { code: -32601, message: `不支持 ${msg.method}` } });
      } catch (e) {
        out({ id: msg.id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } });
      }
    })();
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });
}

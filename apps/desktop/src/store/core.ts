import type { Conversation, DocumentSummary } from '@tibi/core';
import { create } from 'zustand';
import { errorInfo, isTauri, rpc, type Result } from '../rpc';
import { tl } from '../lib/i18n';

/**
 * Core 状态：启动时取一次，事件驱动刷新；连不上时 connected = false，界面显示空状态而不崩。
 * 左栏（最近、连续天数）与首页"今天"共用这里的数。
 */
interface CoreState {
  status?: Result<'system.status'>;
  connected: boolean;
  error?: string;
  due: number;
  goal: number;
  nickname: string;
  todayMinutes: number;
  streak: number;
  docCount: number;
  wordCount: number;
  /** 订阅未读数（侧栏角标） */
  feedUnread: number;
  /** 电台未读数（侧栏角标） */
  radioUnread: number;
  recentDocs: DocumentSummary[];
  recentChats: Conversation[];
  refresh(): Promise<void>;
  retry(): Promise<void>;
  refreshChats(): Promise<void>;
  refreshFeeds(): Promise<void>;
}

type RefreshScope = 'all' | 'terms' | 'docs' | 'settings' | 'status';

let inflightRefresh: Promise<void> | undefined;
const pendingScopes = new Set<RefreshScope>();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

async function runRefresh(set: (p: Partial<CoreState>) => void, scopes: Set<RefreshScope>): Promise<void> {
  const all = scopes.has('all');
  const patch: Partial<CoreState> = {};

  if (all || scopes.has('settings') || scopes.has('status')) {
    try {
      const status = await rpc.call('system.status', {});
      set({ status, connected: true, error: undefined });
    } catch (e) { set({ connected: false, error: errorInfo(e).message }); return; }
  }

  const tasks: Promise<void>[] = [];
  if (all || scopes.has('terms')) {
    tasks.push(rpc.call('terms.list', { view: 'due', limit: 1 }).then(t => {
      patch.due = t.counts?.due ?? t.total ?? 0;
      patch.wordCount = t.counts?.all ?? 0;
    }, () => {}));
  }
  if (all || scopes.has('docs')) {
    tasks.push(rpc.call('documents.list', { limit: 1 }).then(r => { patch.docCount = r.total; }, () => {}));
    tasks.push(rpc.call('documents.list', { sort: 'opened', status: 'reading', limit: 5 }).then(r => { patch.recentDocs = r.items; }, () => {}));
  }
  if (all) {
    tasks.push(rpc.call('feeds.status', {}).then(s => { patch.feedUnread = s.unread; patch.radioUnread = s.radio_unread ?? 0; }, () => {}));
    tasks.push(rpc.call('chat.list', { limit: 50 }).then(c => { patch.recentChats = c; }, () => {}));
  }
  if (all || scopes.has('settings')) {
    tasks.push(rpc.call('profile.get', {}).then(p => {
      patch.goal = p.daily_goal_minutes || 20;
      const nick = (p.assistant_prefs?.nickname || p.display_name || '').trim();
      patch.nickname = nick === '你' ? '' : nick;
    }, () => {}));
  }
  if (all || scopes.has('terms') || scopes.has('docs')) {
    tasks.push(rpc.call('stats.summary', { range: 30 }).then(s => { patch.streak = s.streak ?? 0; }, () => {}));
    tasks.push(rpc.call('stats.series', { metrics: ['minutes'], days: 1 }).then(s => { patch.todayMinutes = Math.round(s.series.minutes?.at(-1) ?? 0); }, () => {}));
  }

  if (tasks.length) {
    await Promise.all(tasks);
    if (Object.keys(patch).length) set(patch);
  }
}

function enqueueRefresh(set: (p: Partial<CoreState>) => void, scope: RefreshScope): Promise<void> {
  pendingScopes.add(scope);
  if (inflightRefresh) return inflightRefresh;
  const loop = (async () => {
    while (pendingScopes.size > 0) {
      const batch = new Set(pendingScopes);
      pendingScopes.clear();
      await runRefresh(set, batch);
    }
  })().finally(() => { inflightRefresh = undefined; });
  inflightRefresh = loop;
  return loop;
}

export const useCore = create<CoreState>((set, get) => ({
  connected: false, due: 0, docCount: 0, wordCount: 0, feedUnread: 0, radioUnread: 0, goal: 20, nickname: '', todayMinutes: 0, streak: 0, recentDocs: [], recentChats: [],
  refresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = undefined; }
    return enqueueRefresh(set, 'all');
  },
  async retry() {
    if (isTauri() && !get().connected) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('core_restart');
      } catch (e) {
        set({ connected: false, error: errorInfo(e).message });
        return;
      }
    }
    await get().refresh();
  },
  async refreshChats() {
    await rpc.call('chat.list', { limit: 50 }).then(c => set({ recentChats: c }), () => {});
  },
  async refreshFeeds() {
    await rpc.call('feeds.status', {}).then(s => set({ feedUnread: s.unread, radioUnread: s.radio_unread ?? 0 }), () => {});
  },
}));

let bound = false;
export function bindCoreEvents() {
  if (bound) return; bound = true;
  const scheduled = new Set<RefreshScope>();
  const scheduleRefresh = (scope: RefreshScope) => {
    scheduled.add(scope);
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      const batch = [...scheduled];
      scheduled.clear();
      for (const s of batch) pendingScopes.add(s);
      void enqueueRefresh(useCore.setState, batch[0] ?? 'all');
    }, 120);
  };
  rpc.on('data.changed', d => {
    if (d.table === 'cards' || d.table === 'terms' || d.table === 'term_contexts') {
      scheduleRefresh('terms');
    } else if (d.table === 'documents') {
      scheduleRefresh('docs');
    } else if (d.table === 'settings') {
      scheduleRefresh('settings');
    } else if (d.table === 'feed_items' || d.table === 'feeds') {
      void useCore.getState().refreshFeeds();
    }
  });
  rpc.on('import.done', () => scheduleRefresh('all'));
  rpc.on('approval.requested', () => scheduleRefresh('status'));
  rpc.on('approval.resolved', () => scheduleRefresh('status'));
  rpc.on('core.exited', d => useCore.setState({ connected: false, error: d.message || tl('Core 断开了') }));
  rpc.on('core.error', d => useCore.setState({ connected: false, error: d.message || tl('Core 断开了') }));
}

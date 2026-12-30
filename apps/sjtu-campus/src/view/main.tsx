import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  CalendarDays,
  Cloud,
  GraduationCap,
  IdCard,
  LogIn,
  LogOut,
  Video,
} from 'lucide-react';
import { ready, type PageContext } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { Spinner } from '@kynthos/ui/Spinner';
import { PanelHeader } from '@kynthos/ui/PanelHeader';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

export const CANVAS_TICKET_CONNECTION = 'sjtu.canvas/classroom.ticket';

const services = [
  { name: '课表', description: '本科和研究生课表、考试安排', Icon: CalendarDays },
  { name: '成绩与学业', description: '成绩、学积分、学业进度和培养方案', Icon: GraduationCap },
  { name: '选课社区', description: '课程目录和教学大纲', Icon: BookOpen },
  { name: '课堂视频', description: '课次、录像和语音文稿', Icon: Video },
  { name: '交大云盘', description: '在项目菜单里上传或拉取本地项目', Icon: Cloud },
];

export type CampusState = { connected: boolean; connections: string[] };

export function Campus({ api }: { api: PageContext }) {
  const [state, setState] = useState<CampusState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const mountedRef = useRef(true);
  const connectedRef = useRef<boolean | null>(null);
  const syncSeqRef = useRef(0);
  const settledSyncSeqRef = useRef(0);
  const syncAppliedVersionRef = useRef(0);
  const eventVersionRef = useRef(0);
  const actionSeqRef = useRef(0);
  const syncRef = useRef<() => void>(() => {});

  useEffect(() => {
    mountedRef.current = true;
    const sync = () => {
      const syncSeq = ++syncSeqRef.current;
      api.backend
        .call<CampusState>('state')
        .then((next) => {
          if (!mountedRef.current || syncSeq !== syncSeqRef.current) return;
          syncAppliedVersionRef.current++;
          if (connectedRef.current !== null && connectedRef.current !== next.connected) {
            setActionError('');
          }
          connectedRef.current = next.connected;
          setState(next);
          setLoadError('');
        })
        .catch((cause) => {
          if (!mountedRef.current || syncSeq !== syncSeqRef.current) return;
          setLoadError(cause instanceof Error ? cause.message : '无法读取登录状态');
        })
        .finally(() => {
          settledSyncSeqRef.current = Math.max(settledSyncSeqRef.current, syncSeq);
          if (mountedRef.current && syncSeq === syncSeqRef.current) setLoading(false);
        });
    };
    syncRef.current = sync;
    const off = api.backend.subscribe('state', () => {
      eventVersionRef.current++;
      sync();
    });
    sync();
    return () => {
      mountedRef.current = false;
      syncRef.current = () => {};
      off();
    };
  }, [api]);

  const submit = async () => {
    const actionSeq = ++actionSeqRef.current;
    const eventVersionAtStart = eventVersionRef.current;
    const syncVersionAtStart = syncAppliedVersionRef.current;
    const targetConnected = state ? !state.connected : null;
    const isRetry = !state;
    setBusy(true);
    setActionError('');
    setLoadError('');
    try {
      const next = await api.backend.call<CampusState>(
        state ? (state.connected ? 'logout' : 'login') : 'state',
      );
      if (!mountedRef.current || actionSeq !== actionSeqRef.current) return;
      setLoadError('');
      setActionError('');
      setLoading(false);
      const hadEventDuringAction = eventVersionRef.current > eventVersionAtStart;
      const hasUnsettledEventSync =
        hadEventDuringAction && syncSeqRef.current > settledSyncSeqRef.current;
      const syncedDuringAction = syncAppliedVersionRef.current > syncVersionAtStart;
      // 总是递增 syncSeqRef 丢弃操作完成前发出的陈旧快照（防止旧状态回退操作结果）。
      syncSeqRef.current++;
      if (!syncedDuringAction || next.connected !== connectedRef.current) {
        connectedRef.current = next.connected;
        setState(next);
      }
      // 若操作期间触发的事件同步尚未结算，安排一次操作后的最终状态核对。
      if (hasUnsettledEventSync) {
        syncRef.current();
      }
    } catch (cause) {
      if (!mountedRef.current || actionSeq !== actionSeqRef.current) return;
      if (targetConnected !== null && connectedRef.current === targetConnected) {
        setActionError('');
      } else {
        setActionError(
          cause instanceof Error ? cause.message : state ? '校园登录失败' : '无法读取登录状态',
        );
      }
    } finally {
      if (mountedRef.current && actionSeq === actionSeqRef.current) {
        setBusy(false);
        if (isRetry) setLoading(false);
      }
    }
  };

  const error = actionError || loadError;

  const hasCanvasTicket = state?.connections.includes(CANVAS_TICKET_CONNECTION) ?? false;
  const extraConnections =
    state?.connections.filter((name) => name !== CANVAS_TICKET_CONNECTION) ?? [];

  return (
    <main className="flex h-full flex-col bg-surface text-ink">
      <PanelHeader>
        <IdCard className="size-4" />
        <h1 className="font-medium">校园登录</h1>
      </PanelHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-2xl px-5 py-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="grid size-11 place-items-center rounded-card bg-fill">
                <GraduationCap className="size-6" />
              </div>
              <div>
                <h2 className="text-lg font-semibold">jAccount</h2>
                <p className="text-sm text-ink-3">
                  {loading && !state
                    ? '正在检查校园登录状态…'
                    : state?.connected
                      ? '已保存校园会话'
                      : '上海交通大学统一身份认证'}
                </p>
              </div>
            </div>
            <Button
              onClick={() => void submit()}
              disabled={busy || (loading && !state)}
              variant={state?.connected ? 'secondary' : 'primary'}
            >
              {busy || (loading && !state) ? (
                <Spinner />
              ) : state?.connected ? (
                <LogOut />
              ) : (
                <LogIn />
              )}
              {busy
                ? '正在处理…'
                : loading && !state
                  ? '正在检查…'
                  : state?.connected
                    ? '退出登录'
                    : state
                      ? '登录 jAccount'
                      : '重试'}
            </Button>
          </div>
          {error && (
            <p className="mt-3 text-sm text-danger" role="alert">
              {error}
            </p>
          )}
          <p className="mt-5 text-sm leading-relaxed text-ink-2">
            登录后，已安装并获得授权的校园应用可以使用下列服务。登录会话加密保存在这台设备上。退出后需要重新登录。
          </p>
          <h3 className="mt-8 border-b border-line pb-2 text-sm font-medium">可连接的应用</h3>
          <ul className="divide-y divide-line">
            {services.map(({ Icon, name, description }) => (
              <li className="flex items-center gap-3 py-3" key={name}>
                <Icon className="size-5 shrink-0 text-ink-3" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium">{name}</p>
                    {name === '课堂视频' && state && (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] ${
                          hasCanvasTicket ? 'bg-fill text-ink-2' : 'border border-line text-ink-3'
                        }`}
                      >
                        {hasCanvasTicket ? '已关联 Canvas 自动续票' : '未关联 Canvas 自动续票'}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-ink-3">{description}</p>
                </div>
              </li>
            ))}
          </ul>
          {extraConnections.length > 0 && (
            <p className="mt-3 text-xs text-ink-3">已授权外部连接：{extraConnections.join('、')}</p>
          )}
          <p className="mt-4 text-xs leading-relaxed text-ink-3">
            Canvas、邮箱、水源社区和选课社区的 API 密钥在各自的应用内单独管理。
          </p>
        </div>
      </div>
    </main>
  );
}

export function mountCampusApp(api: PageContext, container: HTMLElement) {
  const stopTheme = applyTheme() as unknown;
  const root = createRoot(container);
  root.render(<Campus api={api} />);
  return {
    unmount() {
      root.unmount();
      if (typeof stopTheme === 'function') (stopTheme as () => void)();
    },
  };
}

if (typeof document !== 'undefined' && document.getElementById('root')) {
  void ready.then((api) => {
    const el = document.getElementById('root');
    if (el) mountCampusApp(api, el);
  });
}

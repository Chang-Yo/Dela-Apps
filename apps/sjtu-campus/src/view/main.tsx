import { createRoot } from 'react-dom/client';
import { useState } from 'react';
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
import { Button } from '@dela-agent/ui/button';
import { Spinner } from '@dela-agent/ui/spinner';
import { PanelHeader } from '@dela-agent/ui/panel-header';
import './style.css';

const services = [
  { name: '课表', description: '本科和研究生课表、考试安排', Icon: CalendarDays },
  { name: '成绩与学业', description: '成绩、学积分、学业进度和培养方案', Icon: GraduationCap },
  { name: '选课社区', description: '课程目录和教学大纲', Icon: BookOpen },
  { name: '课堂视频', description: '课次、录像和语音文稿', Icon: Video },
  { name: '交大云盘', description: '在项目菜单里上传或拉取本地项目', Icon: Cloud },
];

type State = { connected: boolean };
function Campus({ api, initial }: { api: PageContext; initial: State | null }) {
  const [state, setState] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initial ? '' : '无法读取登录状态');
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      setState(
        await api.backend.call<State>(state ? (state.connected ? 'logout' : 'login') : 'state'),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '校园登录失败');
    } finally {
      setBusy(false);
    }
  };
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
                  {state?.connected ? '已保存校园会话' : '上海交通大学统一身份认证'}
                </p>
              </div>
            </div>
            <Button
              onClick={() => void submit()}
              disabled={busy}
              variant={state?.connected ? 'secondary' : 'default'}
            >
              {busy ? <Spinner /> : state?.connected ? <LogOut /> : <LogIn />}
              {busy
                ? '正在处理…'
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
                <div>
                  <p className="text-sm font-medium">{name}</p>
                  <p className="mt-0.5 text-xs text-ink-3">{description}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-4 text-xs leading-relaxed text-ink-3">
            Canvas、邮箱、水源社区和选课社区的 API 密钥在各自的应用内单独管理。
          </p>
        </div>
      </div>
    </main>
  );
}

void ready.then(async (api) => {
  const theme = matchMedia('(prefers-color-scheme: dark)');
  const update = () => document.documentElement.classList.toggle('dark', theme.matches);
  update();
  theme.addEventListener('change', update);
  const initial = await api.backend.call<State>('state').catch(() => null);
  createRoot(document.getElementById('root')!).render(<Campus api={api} initial={initial} />);
});

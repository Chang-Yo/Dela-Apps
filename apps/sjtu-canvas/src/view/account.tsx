import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PageContext } from '@dela-agent/sdk/client';
import { BookOpen, ExternalLink, KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';
import { Button } from '@kynthos/ui/Button';
import { Input } from '@kynthos/ui/Input';
import { ConnectCard } from '../../../../shared/ConnectCard';
import { AlertDialog } from '@kynthos/ui/AlertDialog';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogContent,
  DialogDescription,
} from '@kynthos/ui/Dialog';
import type { CanvasState } from '../contract';

function ConnectForm({ api, done }: { api: PageContext; done?: () => void }) {
  const cache = useQueryClient();
  const settings = useMutation({ mutationFn: () => api.backend.call('settings') });
  // 不把访问令牌放进 React Query 的请求记录。
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  async function submit() {
    if (pending || !input.current) return;
    const token = input.current.value.trim();
    if (!token) {
      setError('请粘贴 Canvas 访问令牌');
      input.current.focus();
      return;
    }
    input.current.value = '';
    setPending(true);
    setError(undefined);
    try {
      const state = await api.backend.call<CanvasState>('connect', token);
      // 切换账号或重新连接后立刻清除旧详情、旧作业查询缓存与旧刷新进度（满足 A11 账号隔离）。
      cache.removeQueries({ queryKey: ['canvas', 'page'] });
      cache.removeQueries({ queryKey: ['canvas', 'assignments'] });
      cache.setQueryData(['assignmentsSync'], null);
      cache.setQueryData(['canvas'], state);
      done?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '连接失败');
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="grid w-full gap-4 text-sm leading-relaxed">
      <ol className="list-decimal space-y-1 ps-5 text-ink-2">
        <li>登录交大 Canvas，在个人设置中创建新的访问许可证。</li>
        <li>填写用途和到期日期，复制生成的令牌并粘贴到下方。</li>
      </ol>
      <Button
        className="justify-self-start"
        variant="outline"
        size="sm"
        onClick={() => settings.mutate()}
      >
        打开 Canvas 设置 <ExternalLink />
      </Button>
      <div className="grid gap-3">
        <label className="grid gap-1.5 font-medium">
          访问令牌
          <Input
            ref={input}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submit();
            }}
            type="password"
            name="token"
            required
            maxLength={4096}
            autoComplete="off"
            placeholder="Access Token"
            disabled={pending}
          />
        </label>
        {(error || settings.error) && (
          <p role="alert" className="text-danger">
            {error || settings.error?.message}
          </p>
        )}
        <Button type="button" onClick={() => void submit()} disabled={pending}>
          {pending ? '验证中…' : '连接 Canvas'}
        </Button>
      </div>
    </div>
  );
}

export function Connect({ api }: { api: PageContext }) {
  return (
    <main className="grid h-full place-items-center overflow-auto bg-inset p-4">
      <ConnectCard
        icon={BookOpen}
        title="连接 Canvas"
        description="同步交大课程、课件、作业和公告。令牌由 Delion 在本机加密保存。"
      >
        <ConnectForm api={api} />
      </ConnectCard>
    </main>
  );
}

export function Account({ api, onChange }: { api: PageContext; onChange: () => void }) {
  const [action, setAction] = useState<'account' | 'disconnect' | null>(null);
  const cache = useQueryClient();
  const disconnect = useMutation({
    mutationFn: () => api.backend.call<CanvasState>('disconnect'),
    onSuccess: (state) => {
      // 断开连接后同步清理详情、作业列表缓存及进度状态，防止旧账号信息残留。
      cache.removeQueries({ queryKey: ['canvas', 'page'] });
      cache.removeQueries({ queryKey: ['canvas', 'assignments'] });
      cache.setQueryData(['assignmentsSync'], null);
      cache.setQueryData(['canvas'], state);
      onChange();
      setAction(null);
    },
  });
  return (
    <>
      <Button
        aria-label="管理 Canvas 连接"
        title="管理 Canvas 连接"
        variant="ghost"
        size="icon-sm"
        onClick={() => setAction('account')}
      >
        <KeyRound />
      </Button>
      <Dialog
        open={action === 'account'}
        onOpenChange={(open) => {
          if (!open) setAction(null);
        }}
      >
        <DialogContent closeLabel="关闭" className="max-w-sm">
          <DialogHeader>
            <DialogTitle>管理 Canvas 连接</DialogTitle>
          </DialogHeader>
          <DialogDescription className="mb-3">
            更新令牌后，同一账号的课程缓存与已读记录会保留。
          </DialogDescription>
          <ConnectForm
            api={api}
            done={() => {
              onChange();
              setAction(null);
            }}
          />
          <Button
            className="mt-2 w-full text-danger"
            variant="ghost"
            onClick={() => setAction('disconnect')}
          >
            断开连接
          </Button>
        </DialogContent>
      </Dialog>
      <AlertDialog
        cancelLabel="取消"
        open={action === 'disconnect'}
        onOpenChange={(open) => {
          if (!open) setAction(null);
        }}
        title="断开 Canvas 连接？"
        description={
          disconnect.error?.message ??
          '将移除本机令牌，课程缓存仍保留在本机。重新连接后可以继续使用。'
        }
        actionLabel="断开连接"
        isActionLoading={disconnect.isPending}
        onAction={() => disconnect.mutate()}
      />
    </>
  );
}

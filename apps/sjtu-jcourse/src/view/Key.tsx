import type { PageContext } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { ConnectCard } from '../../../../shared/ConnectCard';
import { AlertDialog } from '@kynthos/ui/AlertDialog';
import { Input } from '@kynthos/ui/Input';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, KeyRound } from 'lucide-react';
import { useRef, useState } from 'react';

export function Key({
  api,
  configured,
  done,
}: {
  api: PageContext;
  configured: boolean;
  done: () => void;
}) {
  const cache = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string>();
  const open = useMutation({ mutationFn: () => api.backend.call('keyPage') });
  async function change(disconnect: boolean) {
    if (pending || !input.current) return;
    const key = input.current.value.trim();
    if (!disconnect && !key) {
      input.current.focus();
      setError('请填写选课社区 API Key');
      return;
    }
    input.current.value = '';
    setError(undefined);
    setPending(true);
    try {
      const connected = await api.backend.call<boolean>(
        disconnect ? 'disconnect' : 'connect',
        disconnect ? undefined : key,
      );
      cache.removeQueries({ queryKey: ['community'] });
      cache.setQueryData(['configured'], connected);
      done();
    } catch (error) {
      setError(error instanceof Error ? error.message : '连接更新失败');
    } finally {
      setPending(false);
      setConfirm(false);
    }
  }
  return (
    <div className="grid w-full gap-3 text-sm">
      <p className="text-ink-2">
        登录选课社区，创建个人 API Key 并粘贴到下方。密钥由 Delion 在本机加密保存。
      </p>
      <Button
        className="justify-self-start"
        variant="outline"
        size="sm"
        onClick={() => open.mutate()}
      >
        打开 API Key 页面 <ExternalLink />
      </Button>
      <Input
        type="password"
        ref={input}
        placeholder={configured ? '输入新的 API Key' : '输入 API Key'}
        aria-label="选课社区 API Key"
        autoComplete="off"
        maxLength={4096}
        disabled={pending}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) void change(false);
        }}
      />
      {(error || open.error) && (
        <p role="alert" className="text-danger">
          {error || open.error?.message}
        </p>
      )}
      <Button disabled={pending} onClick={() => void change(false)}>
        {pending ? '处理中…' : configured ? '更新 API Key' : '连接选课社区'}
      </Button>
      {configured && (
        <Button
          disabled={pending}
          className="text-danger"
          variant="ghost"
          onClick={() => setConfirm(true)}
        >
          断开连接
        </Button>
      )}
      <AlertDialog
        cancelLabel="取消"
        open={confirm}
        onOpenChange={setConfirm}
        title="断开选课社区连接？"
        description="将删除本机保存的社区 API Key。教务网的开课、大纲和进度查询仍可使用。"
        actionLabel="断开连接"
        isActionLoading={pending}
        onAction={() => void change(true)}
      />
    </div>
  );
}

export function Connect({ api }: { api: PageContext }) {
  return (
    <ConnectCard
      className="mx-auto"
      icon={KeyRound}
      title="连接选课社区"
      description="连接后可以按课程名称或代码查询教师、评分和同学评价。"
    >
      <Key api={api} configured={false} done={() => {}} />
    </ConnectCard>
  );
}

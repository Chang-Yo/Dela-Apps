import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, LogIn } from 'lucide-react';
import { errorMessage } from './bridge';
import { Alert } from '@kynthos/ui/Alert';
import { Button } from '@kynthos/ui/Button';
import { ConnectCard } from '../../../../shared/ConnectCard';
import { ShuiyuanIcon } from './shuiyuan-icon';
import { Textarea } from '@kynthos/ui/Textarea';
import { showToast } from '../../../../shared/feedback';
import { shuiyuanClient } from './use-shuiyuan';

export function BindCard({ corrupted = false }: { corrupted?: boolean }) {
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-y-auto p-6">
      <ConnectCard
        className="m-auto"
        description="在浏览器中授权水源社区读取帖子和通知，并以你的身份回复、点赞、收藏和发送私信。"
        icon={ShuiyuanIcon}
        title="连接水源社区"
      >
        {corrupted ? (
          <Alert className="w-full" role="alert">
            本地水源授权记录已损坏，请重新授权连接。
          </Alert>
        ) : null}
        <BindForm />
      </ConnectCard>
    </div>
  );
}

export function BindForm() {
  const inputId = useId();
  const queryClient = useQueryClient();
  const [payload, setPayload] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [bindBusy, setBindBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const startAuth = async () => {
    setAuthBusy(true);
    setError(null);
    try {
      await shuiyuanClient.startAuth();
    } catch (reason) {
      showToast({ tone: 'danger', title: '打开授权页面失败', description: errorMessage(reason) });
    }
    setAuthBusy(false);
  };

  const bind = async () => {
    setBindBusy(true);
    setError(null);
    try {
      queryClient.setQueryData(['shuiyuan', 'state'], await shuiyuanClient.bind(payload));
      void queryClient.invalidateQueries({ queryKey: ['shuiyuan'] });
    } catch (reason) {
      setError(errorMessage(reason));
    }
    setBindBusy(false);
  };

  return (
    <>
      <Button disabled={authBusy || bindBusy} onClick={() => void startAuth()}>
        <LogIn className="size-4" />
        {authBusy ? '正在打开授权窗口…' : '登录并授权'}
      </Button>
      <div role="form" className="mt-1 grid w-full gap-2">
        <label
          className="flex items-center gap-1.5 text-xs font-medium text-ink-3"
          htmlFor={inputId}
        >
          <KeyRound className="size-3.5" />
          点击「授权」后，复制浏览器显示的整段授权密文并粘贴到这里
        </label>
        <Textarea
          aria-invalid={Boolean(error)}
          className="min-h-20 resize-y py-2 font-mono text-xs"
          id={inputId}
          onChange={(event) => setPayload(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.metaKey || event.ctrlKey) &&
              !bindBusy &&
              !authBusy &&
              payload.trim()
            ) {
              event.preventDefault();
              void bind();
            }
          }}
          placeholder="粘贴授权密文"
          rows={4}
          spellCheck={false}
          value={payload}
        />
        {error ? <p className="text-xs text-danger">{error}</p> : null}
        <Button
          disabled={bindBusy || authBusy || payload.trim().length === 0}
          type="button"
          onClick={() => void bind()}
        >
          {bindBusy ? '正在绑定…' : '绑定'}
        </Button>
      </div>
    </>
  );
}

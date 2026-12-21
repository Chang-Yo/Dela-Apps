import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from './use-mail';
import { useState } from 'react';
import { Input } from '@dela-agent/ui/input';
import { Button } from '@dela-agent/ui/button';
import { ErrorText } from '@dela-agent/ui/error-text';
import { showToast } from '@dela-agent/ui/toast';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@dela-agent/ui/select';
import type { MailTrashRetention } from '../contract';
import { mailClient, useMailConnection } from './use-mail';

const retentionKey = ['mail', 'trashRetention'];

export function MailStorage({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connection = useMailConnection();
  const submit = async (disconnect: boolean) => {
    setBusy(true);
    setError('');
    try {
      if (disconnect) await connection.disconnect();
      else {
        await connection.updatePassword(password);
        await mailClient.sync();
        showToast({ variant: 'success', title: '邮箱密码已更新' });
      }
      onClose();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const queryClient = useQueryClient();
  const retention = useQuery({
    queryKey: retentionKey,
    queryFn: () => mailClient.trashRetention(),
  }).data;
  const change = useMutation({
    mutationFn: mailClient.setTrashRetention,
    onSuccess: (next) => queryClient.setQueryData(retentionKey, next),
    onError: (error) =>
      showToast({ variant: 'error', title: '保存保留期失败', description: errorMessage(error) }),
  });

  return (
    <div className="grid gap-5">
      <label className="grid gap-2 text-sm">
        更新密码
        <Input
          type="password"
          autoComplete="current-password"
          placeholder="新密码或邮箱授权码"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-ink-2">已删除邮件保留</span>
        {retention !== undefined && (
          <Select
            onValueChange={(value) => change.mutate(Number(value) as MailTrashRetention)}
            value={String(change.isPending ? change.variables : retention)}
          >
            <SelectTrigger aria-label="已删除邮件保留" className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="7">7 天</SelectItem>
              <SelectItem value="30">30 天</SelectItem>
              <SelectItem value="90">90 天</SelectItem>
              <SelectItem value="0">永久</SelectItem>
            </SelectContent>
          </Select>
        )}
      </div>
      <p className="text-xs leading-relaxed text-ink-3">
        本地回收站只管理这台设备的缓存，服务器上的邮件会保留。
      </p>
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex justify-between gap-3">
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          className="text-danger"
          onClick={() => void submit(true)}
        >
          退出登录
        </Button>
        <Button type="button" disabled={busy || !password} onClick={() => void submit(false)}>
          更新密码
        </Button>
      </div>
    </div>
  );
}

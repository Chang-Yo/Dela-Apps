import { CalendarDays, LogIn } from 'lucide-react';
import { Button } from '@dela-agent/ui/button';
import { ConnectCard } from '@dela-agent/ui/connect-card';
export function TimetableConnectCard({
  busy,
  onConnect,
}: {
  busy: boolean;
  onConnect: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto p-6">
      <ConnectCard
        className="m-auto"
        description="登录后读取课程、教师、教室、节次和教学周。登录在独立窗口完成。"
        icon={CalendarDays}
        title="连接教学信息服务网"
      >
        <Button disabled={busy} onClick={onConnect}>
          <LogIn className="size-4" />
          {busy ? '等待登录…' : '登录并同步'}
        </Button>
      </ConnectCard>
    </div>
  );
}

import {
  CircleCheck,
  Cloud,
  CloudDownload,
  CloudUpload,
  Folder,
  TriangleAlert,
  X,
  RefreshCw,
} from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import type { AppProject } from '@dela-agent/sdk';
import { Badge } from '@kynthos/ui/Badge';
import { Button } from '@kynthos/ui/Button';
import { Card } from '@kynthos/ui/Card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@kynthos/ui/Dialog';
import { InfoTip } from '@kynthos/ui/InfoTip';
import { Switch } from '@kynthos/ui/Switch';
import { Spinner } from '@kynthos/ui/Spinner';
import { showToast } from '../../../../shared/feedback';
import { panExclusions, panSecretWarning, type PanState, type PanResult } from '../contract';

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '云盘操作失败，请重试';
}

function call<T>(method: string, input?: unknown): Promise<T> {
  return ready.then((api) => api.backend.call<T>(method, input));
}

function operate(method: 'upload' | 'pull' | 'fetch' | 'cancel', id?: string) {
  void call(method, id).catch((error) =>
    showToast({ title: '云盘操作失败', description: errorMessage(error), tone: 'danger' }),
  );
}

function ResultDialog({ result }: { result: PanResult }) {
  const dismiss = () =>
    void call('dismissResult').catch((error) => {
      showToast({ title: '关闭提示失败', description: errorMessage(error), tone: 'danger' });
    });
  const counts = [
    { label: '上传文件', count: result.uploaded },
    { label: '下载文件', count: result.downloaded },
    { label: '导入项目', count: result.imported },
    { label: '跳过项', count: result.skipped },
  ];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent closeLabel="关闭" className="max-w-2xl">
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2">
            {result.cancelled ? (
              <X className="size-5 shrink-0 text-ink-3" />
            ) : result.issues.length ? (
              <TriangleAlert className="size-5 shrink-0 text-warning" />
            ) : (
              <CircleCheck className="size-5 shrink-0 text-success" />
            )}
            <DialogTitle>{result.cancelled ? '云盘任务已取消' : '云盘操作结果'}</DialogTitle>
          </div>
        </DialogHeader>
        {result.cancelled && <DialogDescription>已完成的文件操作已保留。</DialogDescription>}
        <Card asChild variant="inset" className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <dl>
            {counts.map((item) => (
              <div key={item.label} className="grid gap-0.5">
                <dt className="text-xs text-ink-3">{item.label}</dt>
                <dd className="text-lg font-semibold tabular-nums">{item.count}</dd>
              </div>
            ))}
          </dl>
        </Card>
        {result.issues.length > 0 && (
          <section className="mt-4 grid gap-2">
            <h3 className="flex items-center gap-2 text-xs font-medium text-ink-2">
              处理记录
              <Badge tone="warning" size="2xs">
                {result.issues.length} 项待查看
              </Badge>
            </h3>
            <Card asChild className="max-h-64 divide-y divide-line overflow-y-auto">
              <ul>
                {result.issues.slice(0, 80).map((issue, index) => (
                  <li
                    key={index}
                    className="wrap-anywhere px-3 py-2 text-xs leading-relaxed text-ink-2"
                  >
                    {issue}
                  </li>
                ))}
              </ul>
            </Card>
            {result.issues.length > 80 && (
              <p className="text-xs text-ink-3">另有 {result.issues.length - 80} 项未显示。</p>
            )}
          </section>
        )}
        <footer className="mt-6 flex flex-wrap justify-end gap-2">
          <Button size="sm" onClick={dismiss}>
            完成
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

function PanStorage() {
  const queryClient = useQueryClient();
  const enabled = useQuery({
    queryKey: ['pan', 'autoPull'],
    queryFn: () => call<boolean>('autoPull'),
  }).data;
  const save = useMutation({
    mutationFn: (value: boolean) => call<boolean>('setAutoPull', value),
    onSuccess: (next) => queryClient.setQueryData(['pan', 'autoPull'], next),
    onError: (error) =>
      showToast({ title: '保存失败', description: errorMessage(error), tone: 'danger' }),
  });
  return (
    <section className="flex items-start justify-between gap-6 border-b border-line py-5">
      <div>
        <h2 className="text-sm font-medium text-ink">启动时自动拉取云盘项目</h2>
        <p className="mt-1 text-xs leading-relaxed text-ink-3">
          默认关闭。开启后会拉取已登记的项目，自动导入本机缺少的项目。需要重新登录时请手动拉取。
        </p>
      </div>
      <Switch
        checked={enabled ?? false}
        disabled={enabled === undefined || save.isPending}
        aria-label="启动时自动拉取云盘项目"
        onCheckedChange={(next) => save.mutate(next)}
      />
    </section>
  );
}

export function PanView({ projectId }: { projectId?: string }) {
  const status = useQuery({ queryKey: ['pan', 'state'], queryFn: () => call<PanState>('state') });
  const projects = useQuery({
    queryKey: ['pan', 'projects'],
    queryFn: () => call<AppProject[]>('projects'),
  });
  const busy = !status.data || status.data.busy;
  const items = projects.data ?? [];
  const focus = items.find((project) => project.id === projectId);
  const sorted = focus ? [focus, ...items.filter((project) => project.id !== focus.id)] : items;
  const error = status.error ?? projects.error;
  return (
    <main className="h-full overflow-auto">
      <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-8 sm:py-9">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="flex items-center gap-2 text-xl font-semibold tracking-tight">
            <Cloud className="size-6 text-accent-ink" strokeWidth={1.7} />
            交大云盘
          </h1>
          {status.data?.busy ? (
            <Button variant="ghost" size="sm" onClick={() => operate('cancel')}>
              <X />
              取消任务
            </Button>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => operate('fetch')}>
              <CloudDownload />
              拉取全部项目
            </Button>
          )}
        </header>
        <p className="mt-4 max-w-2xl text-sm leading-relaxed text-ink-2">
          通过交大云盘的 <span className="font-mono text-xs">Dela/projects</span>{' '}
          在设备间同步学习资料。
          同名文件保留较新的版本，时间相同时以本次操作的来源为准。同步不会自动删除文件。
        </p>
        <PanStorage />
        {status.data?.busy && (
          <div
            role="status"
            className="mt-4 flex items-center gap-2 rounded-control bg-selected p-3 text-sm"
          >
            <Spinner size="sm" />
            <span className="truncate">{status.data.message}</span>
          </div>
        )}
        <section aria-label="本机项目" className="mt-6">
          <div className="flex flex-wrap items-center gap-2 pb-2">
            <h2 className="text-sm font-semibold">本机项目</h2>
            <Badge tone="neutral" size="2xs">
              {items.length}
            </Badge>
            <InfoTip
              label="上传范围"
              content={
                <>
                  {panExclusions}
                  {panSecretWarning}
                </>
              }
            />
            <Button
              size="icon-sm"
              variant="ghost"
              className="ml-auto"
              aria-label="刷新项目列表"
              disabled={busy || projects.isFetching}
              onClick={() => void projects.refetch()}
            >
              <RefreshCw />
            </Button>
          </div>
          {error && (
            <p role="alert" className="py-3 text-sm text-danger">
              {errorMessage(error)}
            </p>
          )}
          {projects.isLoading && <p className="py-4 text-sm text-ink-3">正在读取本机项目…</p>}
          {projects.data && projectId && !focus && (
            <p className="py-2 text-sm text-ink-3">原项目已移除，或该项目不支持云盘同步。</p>
          )}
          {projects.data && !items.length && (
            <div className="border-t border-line py-9 text-center text-sm text-ink-3">
              请在工作台新建本地项目，或从云盘拉取已登记的项目。
            </div>
          )}
          <ul className="divide-y divide-line border-y border-line">
            {sorted.map((project) => (
              <li
                key={project.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-4"
              >
                <div className="flex min-w-0 flex-1 basis-52 items-start gap-3">
                  <Folder className="mt-0.5 size-4 shrink-0 text-ink-3" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <strong className="truncate text-sm font-medium">{project.name}</strong>
                      {project === focus && <Badge size="2xs">当前项目</Badge>}
                    </div>
                    <p className="mt-1 break-all text-xs text-ink-3">{project.path}</p>
                  </div>
                </div>
                <div className="ml-auto flex gap-2">
                  <Button
                    disabled={busy}
                    size="sm"
                    variant="ghost"
                    onClick={() => operate('pull', project.id)}
                  >
                    <CloudDownload />
                    拉取到本地
                  </Button>
                  <Button
                    disabled={busy}
                    size="sm"
                    variant="secondary"
                    onClick={() => operate('upload', project.id)}
                  >
                    <CloudUpload />
                    上传到云盘
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-4 text-xs leading-relaxed text-ink-3">{panSecretWarning}</p>
        </section>
      </div>
      {status.data?.result && <ResultDialog result={status.data.result} />}
    </main>
  );
}

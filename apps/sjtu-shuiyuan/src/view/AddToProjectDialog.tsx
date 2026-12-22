import { useQuery } from '@tanstack/react-query';
import { Input } from '@kynthos/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kynthos/ui/Select';
import { Field } from '@kynthos/ui/Field';
import { useState } from 'react';
import { Button } from '@kynthos/ui/Button';
import { errorMessage } from './bridge';
import { showToast } from '../../../../shared/feedback';
import { shuiyuanClient } from './use-shuiyuan';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@kynthos/ui/Dialog';

export function AddToProjectDialog({
  open,
  onClose,
  topicId,
  topicTitle,
}: {
  open: boolean;
  onClose: () => void;
  topicId: number | null;
  topicTitle: string;
}) {
  const [target, setTarget] = useState('folder');
  const [name, setName] = useState('');
  const projects = useQuery({
    queryKey: ['shuiyuan', 'exportProjects'],
    queryFn: shuiyuanClient.projects,
    enabled: open,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setErrorLocal] = useState<string | null>(null);

  const submit = async () => {
    if (busy || topicId === null || (target === 'new' && !name.trim())) return;
    setBusy(true);
    setErrorLocal(null);
    try {
      const file = await shuiyuanClient.exportToProject(
        topicId,
        target === 'folder'
          ? { kind: 'folder' }
          : target === 'new'
            ? { kind: 'new', name: name.trim() }
            : { kind: 'project', id: target.slice('project:'.length) },
      );
      if (file) {
        setTarget('folder');
        setName('');
        showToast({ tone: 'success', title: '已导出 Markdown', description: file.name });
        onClose();
      }
    } catch (reason) {
      setErrorLocal(errorMessage(reason));
    }
    setBusy(false);
  };

  return (
    <Dialog onOpenChange={(next) => (next || busy ? undefined : onClose())} open={open}>
      <DialogContent closeLabel="关闭">
        <div className="flex items-start justify-between gap-4">
          <div>
            <DialogTitle>导出到项目</DialogTitle>
            <DialogDescription>
              将「{topicTitle || '该帖子'}」的可见楼层导出为 Markdown 和配套资料。已有文件会保留。
            </DialogDescription>
          </div>
        </div>
        <div role="form" className="mt-4 grid gap-4">
          <Field label="导出位置">
            <Select value={target} onValueChange={setTarget} disabled={busy}>
              <SelectTrigger aria-label="导出位置" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="folder">选择本地文件夹…</SelectItem>
                {projects.data?.map((project) => (
                  <SelectItem key={project.id} value={'project:' + project.id}>
                    {project.name}
                  </SelectItem>
                ))}
                {projects.data ? <SelectItem value="new">新建项目…</SelectItem> : null}
              </SelectContent>
            </Select>
          </Field>
          {projects.error ? (
            <p role="status" className="text-xs text-ink-3">
              无法加载本地项目，请直接选择文件夹导出。
            </p>
          ) : null}
          {target === 'new' ? (
            <Field label="项目名称">
              <Input
                aria-label="新项目名称"
                value={name}
                autoComplete="off"
                required
                maxLength={160}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void submit();
                  }
                }}
              />
            </Field>
          ) : null}
          {error ? <p className="text-xs text-danger">{error}</p> : null}
          <div className="flex justify-end">
            <Button
              disabled={busy || (target === 'new' && !name.trim())}
              type="button"
              onClick={() => void submit()}
            >
              {busy
                ? '导出中…'
                : target === 'folder'
                  ? '选择文件夹并导出'
                  : target === 'new'
                    ? '新建并导出'
                    : '导出'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

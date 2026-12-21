import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import {
  MAX_FILE_BYTES,
  type MailComposeFile,
  type MailComposeFileKind,
  type MailConfigureInput,
  type MailResult,
  type MailDraftInput,
  type MailDraftSummary,
  type MailState,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailFolderInfo,
  type MailTrashItem,
  type MailTrashRetention,
  type PreparedEmail,
} from '../contract';

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请稍后重试';
}

function call<T>(method: string, input?: unknown): Promise<T> {
  return ready.then((api) => api.backend.call<T>(method, input));
}

function selectFiles(kind: MailComposeFileKind): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (kind === 'inline') input.accept = 'image/png,image/jpeg,image/gif,image/webp';
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
}

async function upload(file: File, kind: MailComposeFileKind) {
  if (file.size > MAX_FILE_BYTES) throw new Error('单个附件不能超过 70 MB');
  if (kind === 'inline' && file.size > 30 * 1024 * 1024)
    throw new Error('正文图片过大，请以附件发送');
  const id = crypto.randomUUID();
  const chunkSize = 2 * 1024 * 1024;
  let result: MailComposeFile | null = null;
  for (let offset = 0; offset < file.size || offset === 0; offset += chunkSize) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取附件失败'));
      reader.onload = () => {
        if (typeof reader.result !== 'string') return reject(new Error('读取附件失败'));
        resolve(reader.result.slice(reader.result.indexOf(',') + 1));
      };
      reader.readAsDataURL(file.slice(offset, offset + chunkSize));
    });
    result = await call<MailComposeFile | null>('uploadChunk', {
      id,
      name: file.name,
      kind,
      size: file.size,
      offset,
      data,
    });
  }
  if (!result) throw new Error('附件未完整传输，请重新添加');
  return result;
}

export const mailClient = {
  state: () => call<MailState>('state'),
  configure: (input: MailConfigureInput) => call<MailResult>('configure', input),
  updatePassword: (password: string) => call<MailResult>('updatePassword', password),
  disconnect: () => call<MailResult>('disconnect'),
  sync: () => call<void>('sync'),
  folders: () => call<MailFolderInfo[]>('folders'),
  messages: (input: { folderId: number; limit: number }) =>
    call<MailMessageSummary[]>('messages', input),
  message: (messageId: number) => call<MailMessageDetail>('message', messageId),
  markSeen: (messageId: number) => call<MailResult>('markSeen', messageId),
  deleteMessage: (messageId: number) => call<MailResult>('deleteMessage', messageId),
  restoreMessage: (messageId: number) => call<MailResult>('restoreMessage', messageId),
  purgeMessage: (messageId: number) => call<MailResult | null>('purgeMessage', messageId),
  emptyTrash: () => call<MailResult | null>('emptyTrash'),
  trash: () => call<MailTrashItem[]>('trash'),
  trashRetention: () => call<MailTrashRetention>('trashRetention'),
  setTrashRetention: (days: MailTrashRetention) =>
    call<MailTrashRetention>('setTrashRetention', days),
  downloadAttachment: (input: { messageId: number; part: string }) =>
    call<MailResult>('downloadAttachment', input),
  async pickComposeFiles(kind: MailComposeFileKind, current: MailComposeFile[], provided?: File) {
    const files = provided ? [provided] : await selectFiles(kind);
    const sameKind = current.filter((file) => file.kind === kind);
    if (sameKind.length + files.length > (kind === 'inline' ? 20 : 30))
      throw new Error('每封邮件最多 30 个附件和 20 张图片');
    if ([...current, ...files].reduce((n, file) => n + file.size, 0) > MAX_FILE_BYTES)
      throw new Error('附件总大小不能超过 70 MB');
    if (
      kind === 'inline' &&
      [...sameKind, ...files].reduce((n, file) => n + file.size, 0) > 30 * 1024 * 1024
    )
      throw new Error('正文图片过大，请以附件发送');
    const picked: MailComposeFile[] = [];
    try {
      for (const file of files) picked.push(await upload(file, kind));
      return picked;
    } catch (error) {
      if (picked.length)
        await call(
          'releaseComposeFiles',
          picked.map((file) => file.id),
        );
      throw error;
    }
  },
  releaseComposeFiles: (ids: string[]) => call<void>('releaseComposeFiles', ids),
  drafts: () => call<MailDraftSummary[]>('drafts'),
  openDraft: (id: string) => call<PreparedEmail>('openDraft', id),
  saveDraft: (input: MailDraftInput) => call<MailDraftSummary>('saveDraft', input),
  deleteDraft: (id: string) => call<boolean>('deleteDraft', id),
  send: (input: { id: string; account: string }) => call<MailResult>('send', input),
};

export const mailStateKey = ['mail', 'state'];
/** 邮箱页的读取都在这一前缀下，退出登录时一并清掉。 */
export const mailBoxKey = ['mail', 'box'];
export const draftsKey = [...mailBoxKey, 'drafts'];

export function useMailState() {
  return useQuery({
    queryKey: mailStateKey,
    queryFn: () => mailClient.state(),
  });
}

export function useMailConnection() {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async (request: Promise<MailResult>) => {
    const result = await request;
    if (!result.ok) throw new Error(result.error);
    queryClient.setQueryData(mailStateKey, await mailClient.state());
  };

  const connect = async (input: MailConfigureInput) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await refresh(mailClient.configure(input));
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const updatePassword = (password: string) => refresh(mailClient.updatePassword(password));

  const disconnect = async () => {
    await refresh(mailClient.disconnect());
    queryClient.removeQueries({ queryKey: mailBoxKey });
  };

  return { busy, error, connect, updatePassword, disconnect, clearError: () => setError(null) };
}

import { leaveComposer } from './compose-close';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from '@dela-agent/ui/dialog';
import { ready } from '@dela-agent/sdk/client';
import { MailStorage } from './MailStorage';
import { FilePenLine, Trash2, Menu, Pencil } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  type MailFolderInfo,
  type MailMessageDetail,
  type MailMessageSummary,
  type MailState,
  type MailTrashItem,
  type PreparedEmail,
} from '../contract';
import { MailAccountForm } from './MailAccountForm';
import { MailFolders, type MailSelection } from './MailFolders';
import { MailMessageList } from './MailMessageList';
import { MailReader } from './MailReader';
import { MailComposer, type MailComposerHandle } from './MailComposer';
import { MailTrashList } from './MailTrashList';
import { formatMailDate, formatFullDate, senderLabel } from './mail-format';
import { Resizable } from '@dela-agent/ui/resizable';
import { Button } from '@dela-agent/ui/button';
import { PanelHeader } from '@dela-agent/ui/panel-header';
import { cn } from '@dela-agent/ui/lib/cn';
import { ConnectCard } from '@dela-agent/ui/connect-card';
import { useMediaQuery } from '@dela-agent/ui/hooks/use-media-query';
import { draftsKey, mailBoxKey, mailClient, useMailConnection, useMailState } from './use-mail';
import { showToast } from '@dela-agent/ui/toast';
import { errorMessage } from './use-mail';
import { Alert } from '@dela-agent/ui/alert';
import { ErrorText } from '@dela-agent/ui/error-text';

const MESSAGE_LIMIT = 300;

// 分级降档阈值按 grid 容器实测宽度计算；自动折叠阈值随 listWidth 浮动，
// 固定常数会在列表被拖宽时漏判，把阅读区挤到不可读。
const STACKED_THRESHOLD = 760;
const FOLDERS_WIDTH = 220;
const READER_COMFORT_WIDTH = 459;
const NARROW_MEDIA_QUERY = '(max-width: 767px)';

/** 回复预填不是本地草稿：不带 savedLocally，避免触发既有草稿的覆盖保存/发送后删除。 */
function replyDraft(source: MailMessageDetail): PreparedEmail {
  const subject = source.subject ?? '';
  const body = source.bodyText ?? '';
  const attribution = `在 ${formatFullDate(source.date) || '未知时间'}，${senderLabel(source)} 写道：`;
  const quoted = body
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return {
    id: `reply-${source.id}`,
    to: source.sender?.address ? [source.sender.address] : [],
    subject: /^\s*re:/i.test(subject) ? subject : `Re: ${subject}`,
    text: body ? `${attribution}\n${quoted}` : attribution,
    files: [],
  };
}

/** 服务器 \Drafts/\Trash 不再显示:侧栏这两个位置由本地草稿与本地回收站取代。 */
const visibleFolders = (list: readonly MailFolderInfo[]) =>
  list.filter((folder) => folder.specialUse !== '\\Drafts' && folder.specialUse !== '\\Trash');

type MailViewProps = {
  openRequest?: { messageId?: number; draftId?: string };
  defaultCollapsed: boolean;
};

export function MailView(props: MailViewProps) {
  const state = useMailState();
  const id = props.openRequest?.draftId;
  const requestedDraft = useQuery({
    queryKey: [...mailBoxKey, 'initialDraft', id],
    queryFn: () => mailClient.openDraft(id!),
    enabled: Boolean(state.data?.account && id),
    gcTime: 0,
  });
  if (state.error)
    return (
      <div className="grid h-full place-items-center">
        <div className="grid max-w-md gap-3 p-6">
          <ErrorText>{errorMessage(state.error)}</ErrorText>
          <Button onClick={() => void state.refetch()}>重新加载邮箱</Button>
        </div>
      </div>
    );
  if (!state.data || (state.data.account && id && requestedDraft.isPending))
    return <p className="grid h-full place-items-center text-sm text-ink-3">正在打开邮箱…</p>;
  return (
    <DesktopMailView
      key={state.data.account?.address}
      state={state.data}
      initialDraft={requestedDraft.data}
      draftFailure={requestedDraft.error}
      {...props}
    />
  );
}

const foldersKey = [...mailBoxKey, 'folders'];
const trashKey = [...mailBoxKey, 'trash'];
const messagesPrefix = [...mailBoxKey, 'messages'];
const messagesKey = (folderId: number | null | undefined) => [...messagesPrefix, folderId];
const messageKey = (id: number | null, readonly: boolean) => [
  ...mailBoxKey,
  'message',
  id,
  readonly,
];

function toastFailure(title: string) {
  return (reason: unknown): never => {
    showToast({ variant: 'error', title, description: errorMessage(reason) });
    throw reason;
  };
}

function decrementUnread(client: QueryClient, folderId: number | undefined) {
  client.setQueryData<MailFolderInfo[]>(foldersKey, (folders) =>
    folders?.map((folder) =>
      folder.id === folderId && folder.unread !== null
        ? { ...folder, unread: Math.max(0, folder.unread - 1) }
        : folder,
    ),
  );
}

/** 读正文即标记已读，同 IMAP 取正文的语义；回收站的只读阅读不标记，恢复时保留原未读状态。 */
async function markSeen(client: QueryClient, message: MailMessageDetail) {
  try {
    const result = await mailClient.markSeen(message.id);
    if (!result.ok) {
      showToast({ variant: 'error', title: '标记已读失败', description: result.error });
      return;
    }
  } catch (reason) {
    showToast({ variant: 'error', title: '标记已读失败', description: errorMessage(reason) });
    return;
  }
  client.setQueryData<MailMessageSummary[]>(messagesKey(message.folderId), (messages) =>
    messages?.map((item) => (item.id === message.id ? { ...item, seen: true } : item)),
  );
  decrementUnread(client, message.folderId);
  client.setQueryData<MailMessageDetail>(
    messageKey(message.id, false),
    (current) => current && { ...current, seen: true },
  );
}

function refreshMailbox(client: QueryClient) {
  void client.invalidateQueries({ queryKey: foldersKey });
  void client.invalidateQueries({ queryKey: messagesPrefix });
  void client.invalidateQueries({ queryKey: trashKey });
}

function DesktopMailView({
  state,
  openRequest,
  initialDraft,
  draftFailure,
  defaultCollapsed,
}: MailViewProps & { state: MailState; initialDraft?: PreparedEmail; draftFailure: Error | null }) {
  const queryClient = useQueryClient();
  const account = state?.account ?? null;
  const accountAddress = account?.address ?? '';
  const [chosen, setChosen] = useState<MailSelection | null>(null);
  const [opened, setOpened] = useState<{ id: number; readonly: boolean } | null>(null);
  // 外部跳转（全局搜索、通知）要打开的邮件，用户在邮箱里另行导航即作废。
  const [pendingTarget, setPendingTarget] = useState(openRequest?.messageId ?? null);
  const [search, setSearch] = useState('');
  const connection = useMailConnection();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [mobileReading, setMobileReading] = useState(false);

  const [foldersCollapsed, setCollapsed] = useState(defaultCollapsed);
  const setFoldersCollapsed = (update: (previous: boolean) => boolean) => {
    const value = update(foldersCollapsed);
    setCollapsed(value);
    void ready.then((api) => api.host.storage.set('foldersCollapsed', value)).catch(() => {});
  };
  const [listWidth, setListWidth] = useState(320);

  const [composing, setComposing] = useState(Boolean(initialDraft));
  const [draft, setDraft] = useState<PreparedEmail | undefined>(initialDraft);
  const [openingDraft, setOpeningDraft] = useState(false);
  const composer = useRef<MailComposerHandle>(null);
  const narrow = useMediaQuery(NARROW_MEDIA_QUERY);
  const [contentWidth, setContentWidth] = useState(Number.POSITIVE_INFINITY);

  const foldersQuery = useQuery({
    queryKey: foldersKey,
    queryFn: () =>
      mailClient
        .folders()
        .then(visibleFolders)
        .catch(
          toastFailure(queryClient.getQueryData(foldersKey) ? '刷新文件夹失败' : '邮箱加载失败'),
        ),
    enabled: account !== null,
  });
  const folders = foldersQuery.data ?? [];
  // 跳转目标先只读一次，确认所在文件夹可见、且不在写信时，按普通阅读呈现。
  const targetQuery = useQuery({
    queryKey: messageKey(pendingTarget, true),
    queryFn: () => mailClient.message(pendingTarget!),
    enabled: pendingTarget !== null && folders.length > 0,
    gcTime: 0,
  });
  const targetFound = folders.some((folder) => folder.id === targetQuery.data?.folderId);
  const target = pendingTarget !== null && targetFound && !composing ? targetQuery.data : undefined;
  const targetFailure =
    pendingTarget === null
      ? null
      : targetQuery.error
        ? errorMessage(targetQuery.error)
        : targetQuery.data && !targetFound
          ? '目标邮件所在的文件夹不可用。'
          : null;

  const inbox = folders.find((folder) => folder.specialUse === '\\Inbox') ?? folders[0];
  const selection: MailSelection | null = target
    ? { kind: 'folder', id: target.folderId! }
    : (chosen ?? (inbox ? { kind: 'folder', id: inbox.id } : null));
  const reading = target ? { id: target.id, readonly: false } : opened;
  const showingReader = mobileReading || target !== undefined;
  const folderId = selection?.kind === 'folder' ? selection.id : null;

  const messagesQuery = useQuery({
    queryKey: messagesKey(folderId),
    queryFn: () =>
      mailClient
        .messages({ folderId: folderId!, limit: MESSAGE_LIMIT })
        .catch(toastFailure('加载邮件失败')),
    enabled: account !== null && folderId !== null,
    gcTime: 0,
  });
  const messages = messagesQuery.data ?? [];

  const detailQuery = useQuery({
    queryKey: messageKey(reading?.id ?? null, reading?.readonly ?? false),
    queryFn: async () => {
      const loaded = await mailClient.message(reading!.id);
      if (!loaded.seen && !reading!.readonly) void markSeen(queryClient, loaded);
      return loaded;
    },
    enabled: account !== null && reading !== null,
    gcTime: 0,
  });

  const draftsQuery = useQuery({
    queryKey: [...draftsKey, accountAddress],
    queryFn: () => mailClient.drafts(),
    enabled: account !== null,
  });
  const localDrafts = draftsQuery.data ?? [];

  const trashQuery = useQuery({
    queryKey: trashKey,
    queryFn: () => mailClient.trash(),
    enabled: account !== null,
  });
  const trashItems = trashQuery.data ?? [];

  // 用户在邮箱里另行导航时，以当前呈现的跳转目标为起点。
  const settleTarget = () => {
    setPendingTarget(null);
    if (!target) return;
    setChosen(selection);
    setOpened(reading);
    setMobileReading(true);
  };

  const closeComposer = () => {
    const close = () => {
      setPendingTarget(null);
      setComposing(false);
      setDraft(undefined);
    };
    if (leaveComposer(close)) close();
  };
  const openDrafts = () => {
    if (!leaveComposer(openDrafts)) return;
    settleTarget();
    setComposing(false);
    setDraft(undefined);
    setChosen({ kind: 'drafts' });
    setMobileDrawerOpen(false);
    void queryClient.invalidateQueries({ queryKey: draftsKey });
  };
  const openTrash = () => {
    if (!leaveComposer(openTrash)) return;
    settleTarget();
    setComposing(false);
    setDraft(undefined);
    setChosen({ kind: 'trash' });
    setMobileDrawerOpen(false);
    void queryClient.invalidateQueries({ queryKey: trashKey });
  };
  const editDraft = async (id: string) => {
    if (openingDraft) return;
    setOpeningDraft(true);
    try {
      setDraft(await mailClient.openDraft(id));
      setComposing(true);
    } catch (reason) {
      showToast({ variant: 'error', title: '打开草稿失败', description: errorMessage(reason) });
    }
    setOpeningDraft(false);
  };

  // 容器宽度驱动分级降档;挂载时在提交阶段同步测量,避免按旧宽度先渲染再闪烁。
  const observeGrid = (element: HTMLDivElement) => {
    setContentWidth(element.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined) setContentWidth(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  };

  const selectFolder = (id: number) => {
    if (!leaveComposer(() => selectFolder(id))) return;
    setPendingTarget(null);
    setComposing(false);
    setDraft(undefined);
    setChosen({ kind: 'folder', id });
    setOpened(null);
    setMobileReading(false);
    void queryClient.resetQueries({ queryKey: messagesKey(id), exact: true });
  };

  const handleSelect = (next: MailSelection) => {
    if (next.kind === 'folder') selectFolder(next.id);
    else if (next.kind === 'drafts') openDrafts();
    else openTrash();
  };

  const handleCompose = () => {
    if (composing && composer.current?.dirty) return;
    settleTarget();
    setDraft(undefined);
    setComposing(!composing);
  };

  const handleReply = (source: MailMessageDetail) => {
    const open = () => {
      settleTarget();
      setDraft(replyDraft(source));
      setComposing(true);
    };
    if (!leaveComposer(open)) return;
    open();
  };

  const openMessage = (id: number, readonly: boolean) => {
    settleTarget();
    setOpened({ id, readonly });
    setMobileReading(stacked);
    void queryClient.resetQueries({ queryKey: messageKey(id, readonly), exact: true });
  };

  // 进入邮箱页或连上账号即后台同步一次，主进程合并重复请求；同步错误经 syncStatus 展示。
  useEffect(() => {
    if (accountAddress) void mailClient.sync().catch(() => {});
  }, [accountAddress]);

  const handleDeleteMessage = async (message: MailMessageDetail) => {
    try {
      const result = await mailClient.deleteMessage(message.id);
      if (!result.ok) {
        showToast({ variant: 'error', title: '删除邮件失败', description: result.error });
        return;
      }
      settleTarget();
      setOpened(null);
      setMobileReading(false);
      queryClient.setQueryData<MailMessageSummary[]>(messagesKey(message.folderId), (prev) =>
        prev?.filter((item) => item.id !== message.id),
      );
      if (!message.seen) decrementUnread(queryClient, message.folderId);
      showToast({ variant: 'success', title: '已移入已删除' });
      void queryClient.invalidateQueries({ queryKey: trashKey });
    } catch (reason) {
      showToast({ variant: 'error', title: '删除邮件失败', description: errorMessage(reason) });
    }
  };

  const handleRestore = async (item: MailTrashItem) => {
    const folderName = item.folderName ?? '原文件夹';
    try {
      const result = await mailClient.restoreMessage(item.id);
      if (!result.ok) {
        showToast({ variant: 'error', title: '恢复邮件失败', description: result.error });
        return;
      }
      queryClient.setQueryData<MailTrashItem[]>(trashKey, (prev) =>
        prev?.filter((row) => row.id !== item.id),
      );
      showToast({ variant: 'success', title: `已恢复到 ${folderName}` });
      refreshMailbox(queryClient);
    } catch (reason) {
      showToast({ variant: 'error', title: '恢复邮件失败', description: errorMessage(reason) });
    }
  };

  const selectedMessageId = reading?.id ?? null;
  const clearReading = (messageId: number) => {
    if (selectedMessageId !== messageId) return;
    setOpened(null);
    setMobileReading(false);
  };

  const handlePurge = async (item: MailTrashItem) => {
    try {
      const result = await mailClient.purgeMessage(item.id);
      if (!result) return;
      if (!result.ok) {
        showToast({ variant: 'error', title: '彻底删除失败', description: result.error });
        return;
      }
      clearReading(item.id);
      queryClient.setQueryData<MailTrashItem[]>(trashKey, (prev) =>
        prev?.filter((row) => row.id !== item.id),
      );
    } catch (reason) {
      showToast({ variant: 'error', title: '彻底删除失败', description: errorMessage(reason) });
    }
  };

  const handleEmptyTrash = async () => {
    try {
      const result = await mailClient.emptyTrash();
      if (!result) return;
      if (!result.ok) {
        showToast({ variant: 'error', title: '清空回收站失败', description: result.error });
        return;
      }
      if (selectedMessageId !== null) clearReading(selectedMessageId);
      queryClient.setQueryData<MailTrashItem[]>(trashKey, []);
    } catch (reason) {
      showToast({ variant: 'error', title: '清空回收站失败', description: errorMessage(reason) });
    }
  };

  const sync = state?.sync ?? null;

  const selectedFolder =
    selection?.kind === 'folder'
      ? (folders.find((folder) => folder.id === selection.id) ?? null)
      : null;
  const readingTrash = selection?.kind === 'trash';

  const keyword = search.trim().toLowerCase();
  const filteredMessages = keyword
    ? messages.filter((message) =>
        [message.subject, senderLabel(message), message.snippet]
          .filter(Boolean)
          .some((field) => (field as string).toLowerCase().includes(keyword)),
      )
    : messages;

  const syncLabel = (() => {
    if (!sync) return '';
    if (sync.phase === 'connecting') return '正在连接…';
    if (sync.phase === 'syncing') {
      return sync.total !== null
        ? `正在同步 ${sync.folderPath ?? ''} ${sync.processed}/${sync.total}`
        : '正在同步…';
    }
    if (sync.phase === 'error') return '同步失败';
    if (account?.lastSyncedAt) return `上次同步 ${formatMailDate(account.lastSyncedAt)}`;
    return '尚未同步';
  })();

  const syncBusy = sync?.phase === 'syncing' || sync?.phase === 'connecting';

  const stacked = narrow || contentWidth < STACKED_THRESHOLD;
  // 非窄屏但容器偏窄时强制折叠文件夹栏，不改持久化偏好；阈值随当前列表宽度浮动。
  const autoCollapseFolders =
    !narrow && contentWidth < FOLDERS_WIDTH + listWidth + 1 + READER_COMFORT_WIDTH;
  const effectiveFoldersCollapsed = foldersCollapsed || autoCollapseFolders;
  const stackedPlacement = narrow ? 'col-span-full row-start-2' : 'col-start-2';

  const listLoading = messagesQuery.isFetching;
  const detail = detailQuery.data ?? null;
  const detailLoading = detailQuery.isFetching;
  const trashLoading = trashQuery.isFetching;
  const detailError = detailQuery.error ? errorMessage(detailQuery.error) : targetFailure;
  const draftError = draftsQuery.error ? errorMessage(draftsQuery.error) : null;
  const trashError = trashQuery.error ? errorMessage(trashQuery.error) : null;

  if (!account) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex min-h-0 flex-1 overflow-y-auto p-6">
          <ConnectCard
            className="m-auto"
            description="邮箱密码由 Dela 在本机加密保管，邮件和草稿仅缓存在此应用内。"
            title="连接邮箱"
          >
            <div className="w-full">
              <MailAccountForm
                error={connection.error}
                onSubmit={connection.connect}
                busy={connection.busy}
              />
            </div>
          </ConnectCard>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {draftFailure && (
        <Alert className="mx-4 mt-3" role="alert">
          {errorMessage(draftFailure)}
        </Alert>
      )}
      {sync?.phase === 'error' && sync.error && (
        <Alert className="mx-4 mt-3" role="alert">
          同步出现问题：{sync.error}
        </Alert>
      )}
      <div
        ref={observeGrid}
        className={cn(
          'grid min-h-0 flex-1',
          narrow
            ? 'grid-cols-1 grid-rows-[auto_minmax(0,1fr)]'
            : stacked
              ? 'grid-cols-[3rem_minmax(0,1fr)]'
              : 'grid-cols-[var(--folder-width)_minmax(320px,var(--list-width))_auto_minmax(0,1fr)]',
        )}
        style={
          {
            '--folder-width': effectiveFoldersCollapsed ? '48px' : '220px',
            '--list-width': `${listWidth}px`,
          } as CSSProperties
        }
      >
        {narrow && (
          <PanelHeader size="lg">
            <Button
              aria-label="选择文件夹"
              onClick={() => setMobileDrawerOpen(true)}
              size="icon-md"
              variant="ghost"
            >
              <Menu />
            </Button>
            <span className="min-w-0 flex-1 truncate text-sm text-ink-2">{accountAddress}</span>
            {!composing && (
              <Button aria-label="写邮件" variant="ghost" size="icon-md" onClick={handleCompose}>
                <Pencil />
              </Button>
            )}
          </PanelHeader>
        )}
        {!narrow && (
          <MailFolders
            onSettings={() => {
              setMobileDrawerOpen(false);
              setSettingsOpen(true);
            }}
            folders={folders}
            foldersCollapsed={effectiveFoldersCollapsed}
            composing={composing}
            selection={selection}
            onSelect={handleSelect}
            draftCount={localDrafts.length}
            trashCount={trashItems.length}
            onCompose={handleCompose}
            account={account}
            sync={sync}
            // 自动折叠期间隐藏开关,避免用户展开后又被强制折叠;宽度恢复后开关随用户偏好回归。
            hideHeader={autoCollapseFolders}
            setFoldersCollapsed={setFoldersCollapsed}
          />
        )}

        {composing ? (
          <MailComposer
            key={draft?.id ?? 'new'}
            className={stacked ? stackedPlacement : 'col-span-3'}
            draft={draft}
            accountAddress={accountAddress}
            onClose={() => void closeComposer()}
            ref={composer}
            onSent={(warning) => {
              setPendingTarget(null);
              setComposing(false);
              setDraft(undefined);
              showToast({ variant: 'success', title: '邮件已发送' });
              if (warning)
                showToast({
                  variant: 'error',
                  title: '请检查发信结果',
                  description: warning,
                });
              void mailClient.sync().catch(() => {});
            }}
          />
        ) : selection?.kind === 'drafts' ? (
          <section
            className={cn(
              'flex min-h-0 flex-col overflow-auto',
              stacked ? stackedPlacement : 'col-span-3',
            )}
            aria-label="本地草稿"
          >
            <PanelHeader size="lg">
              <h2 className="flex items-center gap-2 text-sm font-medium">
                <FilePenLine className="size-4" />
                本地草稿
              </h2>
              <small className="text-xs text-ink-3">{localDrafts.length} 份</small>
            </PanelHeader>
            <div className="min-h-0 flex-1 p-4">
              {draftError && <ErrorText size="sm">{draftError}</ErrorText>}
              {!localDrafts.length && <p className="text-sm text-ink-3">暂无草稿</p>}
              {localDrafts.map((item) => (
                <div key={item.id} className="flex items-center gap-2 border-b py-3">
                  <button
                    disabled={openingDraft}
                    className="min-w-0 flex-1 rounded text-left transition-colors hover:bg-hover-strong"
                    onClick={() => void editDraft(item.id)}
                  >
                    <strong className="block truncate text-sm">{item.subject || '(无主题)'}</strong>
                    <span className="block truncate text-xs text-ink-3">
                      {item.recipientText || '未填写收件人'} ·{' '}
                      {new Date(item.updatedAt).toLocaleString('zh-CN')}
                    </span>
                  </button>
                  <Button
                    aria-label="删除草稿"
                    title="删除草稿"
                    size="icon-md"
                    variant="ghost"
                    onClick={() => {
                      void mailClient
                        .deleteDraft(item.id)
                        .then(
                          (deleted) =>
                            deleted &&
                            queryClient.setQueryData<typeof localDrafts>(
                              [...draftsKey, accountAddress],
                              (items) => items?.filter((row) => row.id !== item.id),
                            ),
                        )
                        .catch((reason) =>
                          showToast({
                            variant: 'error',
                            title: '删除草稿失败',
                            description: errorMessage(reason),
                          }),
                        );
                    }}
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </div>
          </section>
        ) : (
          <>
            {readingTrash ? (
              <MailTrashList
                className={cn(stacked && stackedPlacement, stacked && showingReader && 'hidden')}
                items={trashItems}
                loading={trashLoading}
                error={trashError}
                selectedMessageId={selectedMessageId}
                onOpen={(id) => openMessage(id, true)}
                onRestore={(item) => void handleRestore(item)}
                onPurge={(item) => void handlePurge(item)}
                onEmpty={() => void handleEmptyTrash()}
              />
            ) : (
              <MailMessageList
                className={cn(stacked && stackedPlacement, stacked && showingReader && 'hidden')}
                selectedFolder={selectedFolder}
                filteredMessages={filteredMessages}
                selectedMessageId={selectedMessageId}
                listLoading={listLoading}
                search={search}
                setSearch={setSearch}
                syncBusy={syncBusy}
                syncLabel={syncLabel}
                onSync={() => mailClient.sync()}
                onSelect={(id) => openMessage(id, false)}
              />
            )}
            <Resizable
              className={stacked ? 'hidden' : 'border-line/60'}
              label="调整邮件列表宽度"
              max={480}
              min={320}
              onValueChange={setListWidth}
              value={listWidth}
            />

            <MailReader
              className={cn(stacked && stackedPlacement, stacked && !showingReader && 'hidden')}
              detail={detail}
              detailLoading={detailLoading}
              detailError={detailError}
              accountAddress={accountAddress}
              selectedMessageId={selectedMessageId}
              openMessage={openMessage}
              downloadAttachment={(messageId, part) =>
                mailClient.downloadAttachment({ messageId, part })
              }
              onReply={handleReply}
              onDelete={(target) => void handleDeleteMessage(target)}
              readOnly={readingTrash}
              showBackButton={stacked}
              setMobileReading={(value) => {
                settleTarget();
                setMobileReading(value);
              }}
            />
          </>
        )}
      </div>
      <Dialog open={mobileDrawerOpen && narrow} onOpenChange={setMobileDrawerOpen}>
        <DialogContent size="sm" className="flex h-[85dvh] flex-col">
          <DialogTitle>邮件文件夹</DialogTitle>
          <DialogDescription className="sr-only">选择一个文件夹或编辑邮件</DialogDescription>
          <DialogClose className="absolute top-4 right-4" />
          <MailFolders
            className="min-h-0 flex-1 border-r-0"
            onSettings={() => {
              setMobileDrawerOpen(false);
              setSettingsOpen(true);
            }}
            folders={folders}
            foldersCollapsed={false}
            composing={composing}
            selection={selection}
            onSelect={(next) => {
              setMobileDrawerOpen(false);
              handleSelect(next);
            }}
            draftCount={localDrafts.length}
            trashCount={trashItems.length}
            onCompose={() => {
              setMobileDrawerOpen(false);
              handleCompose();
            }}
            hideHeader
            account={account}
            sync={sync}
            setFoldersCollapsed={setFoldersCollapsed}
          />
        </DialogContent>
      </Dialog>
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent size="sm">
          <DialogTitle>邮箱设置</DialogTitle>
          <DialogDescription className="break-all">{accountAddress}</DialogDescription>
          <DialogClose className="absolute top-4 right-4" />
          <MailStorage onClose={() => setSettingsOpen(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

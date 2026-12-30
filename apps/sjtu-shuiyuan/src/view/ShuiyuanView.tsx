import { useState } from 'react';
import { PencilLine } from 'lucide-react';
import { Alert } from '@kynthos/ui/Alert';
import { Button } from '@kynthos/ui/Button';
import { InlineButton } from '@kynthos/ui/InlineButton';
import { twMerge as cn } from 'tailwind-merge';
import { errorMessage } from './bridge';
import { BindCard } from './BindCard';
import { NewMessageDialog } from './NewMessageDialog';
import { BookmarkList, ListHeader, NotificationList } from './PersonalLists';
import { ShuiyuanHeader } from './ShuiyuanHeader';
import { TopicReader, TopicReaderHeader } from './TopicReader';
import { TopicFeed } from './TopicFeed';
import { useShuiyuan } from './store';
import { useShuiyuanState } from './use-shuiyuan';

export function ShuiyuanView() {
  const state = useShuiyuanState();
  const list = useShuiyuan((state) => state.list);
  const reading = useShuiyuan((state) => state.reading);
  const [messageOpen, setMessageOpen] = useState(false);

  if (!state.data && !state.isError) {
    return (
      <div className="grid h-full place-items-center text-sm text-ink-3">正在读取绑定状态…</div>
    );
  }
  if (state.isError && !state.data) {
    return (
      <div className="grid h-full place-items-center p-6">
        <Alert
          action={<InlineButton onClick={() => void state.refetch()}>重试</InlineButton>}
          className="w-full max-w-md"
          role="alert"
        >
          {errorMessage(state.error)}
        </Alert>
      </div>
    );
  }
  if (!state.data?.connected) return <BindCard corrupted={Boolean(state.data?.corrupted)} />;

  return (
    <div className="flex h-full min-h-0 flex-col bg-surface @container">
      {reading ? (
        <TopicReaderHeader reading={reading} />
      ) : (
        <ShuiyuanHeader username={state.data.username} />
      )}
      <div className="relative min-h-0 flex-1">
        {/* 信息流常驻挂载：进入阅读页后保留滚动位置，返回即时还原。 */}
        <div inert={Boolean(reading)} className="absolute inset-0 overflow-y-auto">
          {list.kind === 'bookmarks' ? (
            <BookmarkList />
          ) : list.kind === 'notifications' ? (
            <NotificationList />
          ) : (
            <>
              {list.kind === 'messages' ? (
                <ListHeader>
                  <Button onClick={() => setMessageOpen(true)} size="sm" variant="outline">
                    <PencilLine className="size-3.5" />
                    新私信
                  </Button>
                </ListHeader>
              ) : null}
              <TopicFeed list={list} />
            </>
          )}
        </div>
        {reading ? (
          // 外层只在从列表进入时滑入；切帖只重挂载阅读器（草稿按帖子从会话内记忆恢复），不露出底下的信息流。
          <div className={cn('absolute inset-0 z-10 bg-surface', 'animate-drawer-right')}>
            <TopicReader key={reading.topicId} reading={reading} />
          </div>
        ) : null}
      </div>
      <NewMessageDialog onOpenChange={setMessageOpen} open={messageOpen} />
    </div>
  );
}

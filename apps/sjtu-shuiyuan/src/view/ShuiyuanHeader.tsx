import { shuiyuanClient, errorMessage } from './bridge';
import { showToast } from '../../../../shared/feedback';
import { useRef, useState, useEffect } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Bell, Bookmark, Mail, RefreshCw, Unplug } from 'lucide-react';
import { Badge } from '@kynthos/ui/Badge';
import { SearchInput } from '@kynthos/ui/SearchInput';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kynthos/ui/Select';
import { twMerge as cn } from 'tailwind-merge';
import { clearSession, useShuiyuan, type ListSelection } from './store';
import { Button } from '@kynthos/ui/Button';
import { listKey, useCounts, useSelectList, useSiteStructure } from './use-shuiyuan';

const SEARCH_DEBOUNCE_MS = 400;
const feedKinds = ['latest', 'featured'] as const;
const feedLabels = { latest: '最新', featured: '精品' };

function PersonalButton({
  active,
  label,
  count,
  icon: Icon,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number | null;
  icon: typeof Bookmark;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-md"
      aria-current={active ? 'page' : undefined}
      aria-label={label}
      className="relative"
      onClick={onClick}
      title={label}
    >
      <Icon strokeWidth={1.8} />
      {count && count > 0 ? (
        <Badge variant="count" className="absolute -right-1.5 -top-1" count={count} />
      ) : null}
    </Button>
  );
}

export function ShuiyuanHeader({ username }: { username: string | null }) {
  const queryClient = useQueryClient();
  const list = useShuiyuan((state) => state.list);
  const structure = useSiteStructure();
  const counts = useCounts();
  const listLoading = useIsFetching({ queryKey: listKey(list), exact: true }) > 0;
  const choose = useSelectList();
  const [search, setSearch] = useState('');
  const [beforeSearch, setBeforeSearch] = useState<ListSelection | null>(null);
  const searchTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(searchTimer.current), []);

  const [disconnecting, setDisconnecting] = useState(false);
  const disconnect = async () => {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      if (await shuiyuanClient.unbind()) {
        await queryClient.cancelQueries();
        queryClient.setQueryData(['shuiyuan', 'state'], {
          connected: false,
          username: null,
          boundAt: null,
        });
        queryClient.removeQueries({ predicate: (query) => query.queryKey[1] !== 'state' });
        await clearSession();
      }
    } catch (error) {
      showToast({ tone: 'danger', title: '解除授权失败', description: errorMessage(error) });
    } finally {
      setDisconnecting(false);
    }
  };

  // 显式切换取消待发的搜索，到点不再抢回列表；离开搜索时清空输入状态。
  const selectList = (next: ListSelection) => {
    window.clearTimeout(searchTimer.current);
    if (next.kind !== 'search') {
      setSearch('');
      setBeforeSearch(null);
    }
    choose(next);
  };

  const changeSearch = (value: string) => {
    setSearch(value);
    window.clearTimeout(searchTimer.current);
    const query = value.trim();
    if (!query) {
      if (list.kind === 'search' && beforeSearch) {
        setBeforeSearch(null);
        choose(beforeSearch);
      }
      return;
    }
    if (list.kind !== 'search') setBeforeSearch(list);
    searchTimer.current = window.setTimeout(
      () => choose({ kind: 'search', query }),
      SEARCH_DEBOUNCE_MS,
    );
  };

  const feedKind =
    list.kind === 'bookmarks' || list.kind === 'messages' || list.kind === 'notifications'
      ? 'latest'
      : list.kind;
  const categoryValue = list.kind === 'category' ? String(list.categoryId) : 'all';
  const tagValue = list.kind === 'tag' ? list.tag : 'all';
  const roots = (structure?.categories ?? []).filter((category) => category.parentId === null);
  const childrenOf = (parentId: number) =>
    (structure?.categories ?? []).filter((category) => category.parentId === parentId);

  return (
    <header className="border-b border-line bg-surface/95 px-4 py-2 backdrop-blur @max-[48rem]:px-3">
      <div className="flex flex-col gap-2 @min-[64rem]:grid @min-[64rem]:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] @min-[64rem]:items-center">
        <div className="flex items-center gap-2.5 @min-[64rem]:contents">
          <div className="flex flex-wrap items-center gap-0.5 @min-[64rem]:col-start-1 @min-[64rem]:row-start-1 @min-[64rem]:justify-self-start">
            <PersonalButton
              active={list.kind === 'bookmarks'}
              count={null}
              icon={Bookmark}
              label="收藏"
              onClick={() => selectList({ kind: 'bookmarks' })}
            />
            <PersonalButton
              active={list.kind === 'notifications'}
              count={counts?.notifications ?? null}
              icon={Bell}
              label="通知"
              onClick={() => selectList({ kind: 'notifications' })}
            />
            <PersonalButton
              active={list.kind === 'messages'}
              count={counts?.messages ?? null}
              icon={Mail}
              label="私信"
              onClick={() => selectList({ kind: 'messages' })}
            />
          </div>
          <div className="ml-auto flex flex-1 flex-wrap items-center justify-end gap-2.5 @min-[64rem]:col-start-3 @min-[64rem]:row-start-1 @min-[64rem]:ml-0 @min-[64rem]:justify-self-end">
            <SearchInput
              aria-label="搜索水源"
              className="min-w-32 max-w-56 flex-1"
              onChange={(event) => changeSearch(event.target.value)}
              placeholder="搜索帖子"
              type="search"
              value={search}
            />
            <Button
              variant="ghost"
              size="icon-md"
              aria-label="解除水源授权"
              title={'解除水源授权 · ' + (username ?? '')}
              disabled={disconnecting}
              onClick={() => void disconnect()}
            >
              <Unplug strokeWidth={1.8} />
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 @min-[64rem]:col-start-2 @min-[64rem]:row-start-1 @min-[64rem]:justify-self-center">
          <SegmentedControl
            aria-label="信息流类型"
            onValueChange={(kind) => {
              if (kind === 'latest' || kind === 'featured') selectList({ kind });
            }}
            options={feedKinds.map((value) => ({ value, label: feedLabels[value] }))}
            value={feedKind === 'latest' || feedKind === 'featured' ? feedKind : ''}
          />
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-line" />
          <Select
            onValueChange={(value) => {
              selectList(
                value === 'all'
                  ? { kind: 'latest' }
                  : { kind: 'category', categoryId: Number(value) },
              );
            }}
            value={categoryValue}
          >
            <SelectTrigger aria-label="类别" className="h-8 w-28 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部类别</SelectItem>
              {roots.flatMap((category) => [
                <SelectItem key={category.id} value={String(category.id)}>
                  {category.name}
                </SelectItem>,
                ...childrenOf(category.id).map((child) => (
                  <SelectItem key={child.id} value={String(child.id)}>
                    └ {child.name}
                  </SelectItem>
                )),
              ])}
            </SelectContent>
          </Select>
          <Select
            onValueChange={(value) => {
              selectList(value === 'all' ? { kind: 'latest' } : { kind: 'tag', tag: value });
            }}
            value={tagValue}
          >
            <SelectTrigger aria-label="标签" className="h-8 w-28 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部标签</SelectItem>
              {(structure?.tags ?? []).slice(0, 60).map((tag) => (
                <SelectItem key={tag.name} value={tag.name}>
                  {tag.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label="刷新"
            onClick={() => {
              selectList(list);
              void queryClient.invalidateQueries({ queryKey: ['shuiyuan', 'counts'] });
            }}
            title="刷新"
          >
            <RefreshCw className={cn(listLoading && 'animate-spin')} strokeWidth={1.8} />
          </Button>
        </div>
      </div>
    </header>
  );
}

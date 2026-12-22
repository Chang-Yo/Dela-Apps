import { Button } from '@kynthos/ui/Button';
import type { ReactElement, ReactNode } from 'react';

import {
  Archive,
  CircleAlert,
  FilePenLine,
  Folder,
  Inbox,
  Settings,
  Pencil,
  Send,
  Star,
  Trash2,
  type LucideIcon,
} from 'lucide-react';

import type { MailFolderInfo, MailAccountInfo, MailSyncStatus } from '../contract';
import { PanelToggle } from '@kynthos/ui/PanelToggle';
import { Tooltip } from '@kynthos/ui/Tooltip';
import { twMerge as cn } from 'tailwind-merge';

const FOLDER_ICONS: Record<string, LucideIcon> = {
  '\\Inbox': Inbox,
  '\\Flagged': Star,
  '\\Sent': Send,
  '\\Junk': CircleAlert,
  '\\Archive': Archive,
};

// 排序档位与主进程 SPECIAL_USE_ORDER 对齐；服务器 \Drafts/\Trash 由本地草稿与回收站取代，
// 档位 1/4 由两个伪条目占用。
const FOLDER_RANKS: Record<string, number> = {
  '\\Inbox': 0,
  '\\Sent': 2,
  '\\Junk': 3,
  '\\Archive': 5,
};

export type MailSelection = { kind: 'folder'; id: number } | { kind: 'drafts' } | { kind: 'trash' };

type SidebarEntry =
  | { kind: 'folder'; folder: MailFolderInfo; rank: number }
  | { kind: 'drafts'; rank: number }
  | { kind: 'trash'; rank: number };

function CollapsedTip({
  collapsed,
  label,
  children,
}: {
  collapsed: boolean;
  label: string;
  children: ReactElement;
}) {
  if (!collapsed) return children;
  return (
    <Tooltip content={label} side="right" delay={300}>
      {children}
    </Tooltip>
  );
}

function RowLabel({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        'grid min-w-0 flex-1 transition-[grid-template-columns,padding-left] duration-base ease-out',
        collapsed ? 'grid-cols-[0fr]' : 'grid-cols-[1fr] pl-2.5',
      )}
    >
      <span
        className={cn(
          'truncate whitespace-nowrap transition-opacity duration-base ease-out',
          collapsed && 'opacity-0',
        )}
      >
        {children}
      </span>
    </span>
  );
}

function SidebarRow({
  collapsed,
  selected,
  icon: Icon,
  label,
  text,
  count = null,
  countLabel,
  showDot = true,
  onSelect,
}: {
  collapsed: boolean;
  selected: boolean;
  icon: LucideIcon;
  label: string;
  text?: string;
  count?: number | null;
  countLabel?: string;
  showDot?: boolean;
  onSelect: () => void;
}) {
  const hasCount = count !== null && count > 0;
  return (
    <CollapsedTip collapsed={collapsed} label={label}>
      <Button
        variant="ghost"
        size="sm"
        aria-current={selected ? 'page' : undefined}
        aria-label={hasCount ? `${label}，${countLabel}` : label}
        className={cn(
          'min-w-0 px-2 text-left text-sm font-normal [&_[data-slot=button-content]]:w-full [&_[data-slot=button-content]]:gap-0',
          selected && 'bg-selected font-medium text-ink',
        )}
        onClick={onSelect}
        type="button"
      >
        <Icon
          className={cn('size-4 shrink-0', selected ? 'text-ink' : 'text-ink-3')}
          strokeWidth={1.8}
        />
        <RowLabel collapsed={collapsed}>{text ?? label}</RowLabel>
        {!collapsed && hasCount && (
          <span
            className={cn('animate-fade-in', 'ml-2.5 shrink-0 text-xs tabular-nums text-ink-3')}
          >
            {count}
          </span>
        )}
        {collapsed && hasCount && showDot && (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-ink"
          />
        )}
      </Button>
    </CollapsedTip>
  );
}

type Props = {
  foldersCollapsed: boolean;
  setFoldersCollapsed: (update: (value: boolean) => boolean) => void;
  account: MailAccountInfo | null;
  folders: MailFolderInfo[];
  sync: MailSyncStatus | null;
  selection: MailSelection | null;
  onSelect: (selection: MailSelection) => void;
  draftCount: number;
  trashCount: number;
  onSettings: () => void;
  composing: boolean;
  onCompose: () => void;
  hideHeader?: boolean;
  className?: string;
};

export function MailFolders({
  foldersCollapsed,
  setFoldersCollapsed,
  account,
  folders,
  sync,
  selection,
  onSelect,
  draftCount,
  trashCount,
  onSettings,
  composing,
  onCompose,
  hideHeader = false,
  className,
}: Props) {
  // 稳定排序:服务器文件夹已按档位+路径排好,同档保持原相对顺序;
  // 草稿箱/已删除常驻占位,避免同步后其他行跳动。
  const entries: SidebarEntry[] = [
    ...folders.map((folder) => ({
      kind: 'folder' as const,
      folder,
      rank: folder.specialUse ? (FOLDER_RANKS[folder.specialUse] ?? 90) : 90,
    })),
    { kind: 'drafts' as const, rank: 1 },
    { kind: 'trash' as const, rank: 4 },
  ].sort((a, b) => a.rank - b.rank);

  return (
    <aside
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden border-r border-line',
        foldersCollapsed && 'items-stretch',
        className,
      )}
    >
      {!hideHeader && (
        <div className="flex h-11 shrink-0 items-center px-3">
          <PanelToggle
            expandLabel="展开"
            collapseLabel="收起"
            collapsed={foldersCollapsed}
            controlsId="mail-folders"
            label="邮件文件夹"
            onToggle={() => setFoldersCollapsed((collapsed) => !collapsed)}
          />
        </div>
      )}
      <nav
        aria-label="邮件文件夹"
        className={cn(
          'grid grid-cols-[minmax(0,1fr)] content-start gap-0.5 overflow-y-auto overflow-x-hidden p-2',
          foldersCollapsed && '[scrollbar-width:none]',
        )}
        id="mail-folders"
      >
        {folders.length === 0 && (
          <p
            className={cn(
              'whitespace-nowrap p-2 text-xs text-ink-3',
              'transition-opacity duration-base ease-out',
              foldersCollapsed && 'opacity-0',
            )}
          >
            {sync?.phase === 'error' ? '同步失败，暂无文件夹' : '正在获取文件夹…'}
          </p>
        )}
        {entries.map((entry) => {
          if (entry.kind === 'folder') {
            const { folder } = entry;
            return (
              <SidebarRow
                collapsed={foldersCollapsed}
                count={folder.unread}
                countLabel={`${folder.unread} 封未读`}
                icon={FOLDER_ICONS[folder.specialUse ?? ''] ?? Folder}
                key={`folder-${folder.id}`}
                label={folder.name}
                onSelect={() => onSelect({ kind: 'folder', id: folder.id })}
                selected={selection?.kind === 'folder' && selection.id === folder.id}
                showDot={folder.specialUse !== '\\Junk'}
              />
            );
          }
          if (entry.kind === 'drafts') {
            return (
              <SidebarRow
                collapsed={foldersCollapsed}
                count={draftCount}
                countLabel={`${draftCount} 份草稿`}
                icon={FilePenLine}
                key="drafts"
                label="草稿箱"
                onSelect={() => onSelect({ kind: 'drafts' })}
                selected={selection?.kind === 'drafts'}
                showDot={false}
              />
            );
          }
          return (
            <SidebarRow
              collapsed={foldersCollapsed}
              count={trashCount}
              countLabel={`${trashCount} 封`}
              icon={Trash2}
              key="trash"
              label="已删除"
              onSelect={() => onSelect({ kind: 'trash' })}
              selected={selection?.kind === 'trash'}
              showDot={false}
            />
          );
        })}
      </nav>
      <div className="mt-auto grid grid-cols-[minmax(0,1fr)] content-start gap-0.5 p-2">
        <SidebarRow
          label="写邮件"
          icon={Pencil}
          selected={composing}
          collapsed={foldersCollapsed}
          onSelect={onCompose}
        />
        <div aria-hidden="true" className="my-2 border-t border-line" />

        <SidebarRow
          label="邮箱设置"
          text={account?.address}
          icon={Settings}
          selected={false}
          collapsed={foldersCollapsed}
          onSelect={onSettings}
        />
      </div>
    </aside>
  );
}

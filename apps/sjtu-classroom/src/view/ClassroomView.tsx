import { lazy, Suspense, useState } from 'react';
import { KeyRound, LogIn, MonitorPlay, RefreshCw } from 'lucide-react';
import { Button } from '@kynthos/ui/Button';
import { ConnectCard } from '../../../../shared/ConnectCard';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { PanelHeader } from '@kynthos/ui/PanelHeader';
import { PanelToggle } from '@kynthos/ui/PanelToggle';
import { Resizable } from '@kynthos/ui/Resizable';
import { useViewportWidth } from '../../../../shared/viewport';
import { twMerge as cn } from 'tailwind-merge';
import { CourseList, CoursePicker } from './CourseList';
import { TranscriptPanel } from './TranscriptPanel';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { DownloadsPanel } from './DownloadsPanel';
import { useClassroom, useClassroomPreferences } from './store';
import { useConnect, useCourses, useSelection } from './use-classroom';
import { Spinner } from '@kynthos/ui/Spinner';

const Player = lazy(async () => ({ default: (await import('./Player')).Player }));
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 360;

export function ClassroomView() {
  const courses = useCourses();
  const connect = useConnect();
  // 没有数据时重读会回到 pending；失败过就停在登录卡，按钮显示读取进度。
  const phase = courses.data ? 'ready' : courses.errorUpdateCount > 0 ? 'connect' : 'loading';

  const savedWidth = useClassroomPreferences((state) => state.sidebarWidth);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const resizing = dragWidth !== null;
  const desktopCollapsed = useClassroomPreferences((state) => state.sidebarCollapsed);
  const listOpen = useClassroom((state) => state.compactListOpen);
  const hasSelection = useClassroom((state) => state.videoId !== null);
  const [sidebarTab, setSidebarTab] = useState<'节次' | '语音'>('节次');
  const viewportWidth = useViewportWidth();

  // 窄窗选课和播放各占一屏，切换时保留播放器，不覆盖桌面侧栏偏好。
  const compact = viewportWidth < 640;
  const collapsed = compact ? hasSelection && !listOpen : desktopCollapsed;
  const toggleSidebar = () => {
    if (compact) useClassroom.setState({ compactListOpen: !listOpen });
    else useClassroomPreferences.setState({ sidebarCollapsed: !desktopCollapsed });
  };
  const maxWidth = Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.round(viewportWidth * 0.3)),
  );
  const width = Math.min(dragWidth ?? savedWidth, maxWidth);
  const effectiveWidth = compact ? '100%' : width;

  return (
    <div className="flex h-full min-h-0 bg-surface">
      {phase === 'loading' && (
        <div className="grid h-full flex-1 place-items-center text-sm text-ink-3">
          正在连接交大视频…
        </div>
      )}
      {phase === 'connect' && (
        <ClassroomConnect
          coursesLoading={courses.isFetching}
          connecting={connect.isPending}
          onConnect={() => connect.mutate()}
        />
      )}
      {phase === 'ready' && (
        <>
          <aside
            id="classroom-courses"
            inert={collapsed}
            aria-label="课程与录像"
            className={cn(
              'flex min-h-0 shrink-0 flex-col overflow-hidden bg-inset transition-[width] duration-base ease-out motion-reduce:transition-none',
              (resizing || compact) && 'transition-none',
              collapsed && 'w-0',
            )}
            style={collapsed ? undefined : { width: effectiveWidth }}
          >
            <div
              className={cn(
                'flex min-h-0 flex-1 flex-col transition-opacity duration-base motion-reduce:transition-none',
                collapsed && 'pointer-events-none opacity-0',
              )}
              style={collapsed ? undefined : { width: effectiveWidth }}
            >
              <PanelHeader variant="plain">
                {(!compact || hasSelection) && (
                  <PanelToggle
                    expandLabel="展开"
                    collapseLabel="收起"
                    collapsed={collapsed}
                    controlsId="classroom-courses"
                    label="课程列表"
                    onToggle={toggleSidebar}
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-xs font-medium text-ink-2">
                  课堂视频
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    aria-label="检查连接并刷新课程"
                    className="hover:bg-hover-strong"
                    disabled={connect.isPending}
                    onClick={() => connect.mutate()}
                    size="icon-xs"
                    title={connect.isPending ? '正在检查连接…' : '检查连接并刷新课程'}
                    variant="ghost"
                  >
                    {connect.isPending ? <Spinner /> : <KeyRound className="size-4" />}
                  </Button>
                  <DownloadsPanel />
                  <Button
                    aria-label="刷新课程"
                    className="hover:bg-hover-strong"
                    disabled={courses.isFetching}
                    onClick={() => void courses.refetch()}
                    size="icon-xs"
                    title="刷新"
                    variant="ghost"
                  >
                    <RefreshCw className={cn('size-4', courses.isFetching && 'animate-spin')} />
                  </Button>
                </div>
              </PanelHeader>
              <CoursePicker />
              <div className="px-3 pb-3">
                <SegmentedControl
                  aria-label="课程与录像"
                  options={['节次', '语音'].map((value) => ({ value, label: value }))}
                  value={sidebarTab}
                  onValueChange={(value) => {
                    if (value === '节次' || value === '语音') setSidebarTab(value);
                  }}
                  className="w-full"
                />
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                {sidebarTab === '节次' ? (
                  <div className="min-h-0 flex-1 overflow-y-auto">
                    <CourseList />
                  </div>
                ) : (
                  <TranscriptPanel />
                )}
              </div>
            </div>
          </aside>
          {!collapsed && !compact && maxWidth > SIDEBAR_MIN_WIDTH && (
            <Resizable
              className="-mx-2 w-5"
              label="调整课程列表宽度"
              controlsId="classroom-courses"
              max={maxWidth}
              min={SIDEBAR_MIN_WIDTH}
              onValueChange={(sidebarWidth) => {
                if (resizing) setDragWidth(sidebarWidth);
                else useClassroomPreferences.setState({ sidebarWidth });
              }}
              onResizingChange={(active) => {
                if (!active && dragWidth !== null)
                  useClassroomPreferences.setState({ sidebarWidth: dragWidth });
                setDragWidth(active ? width : null);
              }}
              value={width}
            />
          )}
          <div className={compact && !collapsed ? 'hidden' : 'flex min-w-0 flex-1'}>
            <PlayerSection collapsed={collapsed} onExpandSidebar={toggleSidebar} />
          </div>
        </>
      )}
    </div>
  );
}

function PlayerSection({
  collapsed,
  onExpandSidebar,
}: {
  collapsed: boolean;
  onExpandSidebar: () => void;
}) {
  const { course, video } = useSelection();

  if (!course || !video) {
    return (
      <section className="relative grid min-w-0 flex-1 place-items-center">
        {collapsed && (
          <div className="absolute left-2 top-2">
            <PanelToggle
              expandLabel="展开"
              collapseLabel="收起"
              collapsed
              controlsId="classroom-courses"
              label="课程列表"
              onToggle={onExpandSidebar}
            />
          </div>
        )}
        <EmptyState
          description="支持跳转、拖拽进度、音量与倍速，也可下载"
          icon={MonitorPlay}
          title="从左侧选择一场录像开始观看"
        />
      </section>
    );
  }
  // key 随场次变化：换场次重挂播放器，内部播放态全部重置。
  return (
    <section className="min-w-0 flex-1" key={video.id}>
      <Suspense
        fallback={
          <div className="grid h-full place-items-center">
            <Spinner />
          </div>
        }
      >
        <Player
          collapsedSidebar={collapsed}
          course={course}
          onExpandSidebar={onExpandSidebar}
          video={video}
        />
      </Suspense>
    </section>
  );
}

function ClassroomConnect({
  connecting,
  coursesLoading,
  onConnect,
}: {
  connecting: boolean;
  coursesLoading: boolean;
  onConnect: () => void;
}) {
  // 登录窗口阶段与登录后的课程拉取都算进行中：按钮停在对应文案，不再退回「登录」。
  const busy = connecting || coursesLoading;

  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto p-6">
      <ConnectCard
        className="m-auto"
        description="登录后读取本学期课程与课堂录像。已连接 Canvas 时自动登录，否则在官方窗口完成，校园会话与课表共用。"
        icon={MonitorPlay}
        title="登录交大视频"
      >
        <Button disabled={busy} onClick={onConnect}>
          {busy ? <Spinner /> : <LogIn className="size-4" />}
          {connecting ? '正在检查连接…' : coursesLoading ? '正在获取视频列表…' : '登录'}
        </Button>
      </ConnectCard>
    </div>
  );
}

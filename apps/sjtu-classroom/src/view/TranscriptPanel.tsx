import { ready } from '@dela-agent/sdk/client';
import type { FileResource } from '@dela-agent/sdk';
import { useState } from 'react';
import { FileOutput, Play, RotateCcw } from 'lucide-react';
import { errorMessage } from './bridge';
import { showToast } from '../../../../shared/feedback';
import type { ClassroomVideo, VideoCourse } from '../contract';
import { Button } from '@kynthos/ui/Button';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { SearchInput } from '@kynthos/ui/SearchInput';
import { twMerge as cn } from 'tailwind-merge';
import { formatTime, lectureFileName, lectureTitle } from './player-format';
import { useClassroom } from './store';
import { classroomClient, useSelection, useTranscript } from './use-classroom';
import { Spinner } from '@kynthos/ui/Spinner';

export function TranscriptPanel() {
  const { course, video } = useSelection();
  if (!course || !video) return <EmptyState title="请先在节次中选择一场录像" />;
  return <TranscriptReader key={video.id} course={course} video={video} />;
}

function TranscriptReader({ course, video }: { course: VideoCourse; video: ClassroomVideo }) {
  const result = useTranscript(video.id);
  const transcript = result.data;
  const loading = !transcript && result.isFetching;
  const error = result.error ? errorMessage(result.error) : '';
  const [query, setQuery] = useState('');
  const [exporting, setExporting] = useState(false);
  const time = useClassroom((state) => state.playbackTime);
  const seekTo = useClassroom((state) => state.seekTo);

  const keyword = query.trim();
  const segments =
    transcript?.segments.filter((segment) =>
      segment.text.toLocaleLowerCase().includes(keyword.toLocaleLowerCase()),
    ) ?? [];
  const [file, setFile] = useState<FileResource | null>(null);
  const exportText = async () => {
    setExporting(true);
    try {
      const { saved } = await classroomClient.exportTranscript({
        videoId: video.id,
        title: lectureFileName(course.name, video),
      });
      if (saved) {
        setFile(saved);
        showToast({ tone: 'success', title: '文稿已导出' });
      }
    } catch (cause) {
      showToast({ tone: 'danger', title: '导出失败', description: errorMessage(cause) });
    }
    setExporting(false);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-3 pb-2">
        {file && (
          <Button
            size="sm"
            variant="link"
            onClick={() => void ready.then((api) => api.host.workbench.openDocument(file))}
          >
            预览文稿副本
          </Button>
        )}
        <p className="mb-2 truncate text-xs text-ink-3">{lectureTitle(video)}</p>
        <div className="flex items-center gap-1">
          <SearchInput
            aria-label="搜索语音文稿"
            className="flex-1"
            placeholder="搜索文稿"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="导出完整文稿"
            title="导出完整文稿"
            disabled={loading || !transcript || exporting}
            onClick={() => void exportText()}
          >
            {exporting ? <Spinner /> : <FileOutput />}
          </Button>
        </div>
      </div>
      <div
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
        aria-label="语音文稿"
        aria-busy={loading}
      >
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-ink-3">
            <Spinner />
            正在加载文稿…
          </div>
        ) : !transcript ? (
          <div className="px-1 py-4 text-xs text-ink-3">
            <p>{error || '该录像暂无语音文稿'}</p>
            <Button
              className="mt-2"
              size="sm"
              variant="ghost"
              onClick={() => void result.refetch()}
            >
              <RotateCcw className="size-3.5" />
              重试
            </Button>
          </div>
        ) : (
          <>
            <p className="px-1 pb-2 text-xs text-ink-3">
              语音识别生成，仅供参考{keyword ? ` · ${segments.length} 段匹配` : ''}
            </p>
            {segments.length === 0 && <EmptyState title="没有匹配的内容" />}
            {segments.map((segment, index) => {
              const active = time * 1000 >= segment.startMs && time * 1000 < segment.endMs;
              return (
                <div
                  key={`${segment.startMs}-${index}`}
                  className={cn(
                    'mb-1 rounded-control px-2 py-2 text-sm leading-relaxed text-ink-2',
                    active && 'bg-selected text-ink',
                  )}
                >
                  <Button
                    variant="ghost"
                    size="2xs"
                    className="mb-1 px-1 tabular-nums text-ink-3"
                    aria-label={`跳转到 ${formatTime(segment.startMs / 1000)}`}
                    onClick={() => seekTo(video.id, segment.startMs / 1000)}
                  >
                    <Play aria-hidden className="size-3" />
                    {formatTime(segment.startMs / 1000)}
                  </Button>
                  <p className="whitespace-pre-wrap break-words">
                    <Highlight text={segment.text} query={keyword} />
                  </p>
                </div>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.split(new RegExp(`(${escaped})`, 'gi')).map((part, index) =>
    index % 2 ? (
      <mark key={index} className="rounded-chip bg-accent-tint text-ink">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}

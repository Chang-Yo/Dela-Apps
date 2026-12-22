// Kynthos 负责进度滑动，播放器在拖动时只预览，松手才定位。
import { Slider } from '@kynthos/ui/Slider';
import { useRef, useState, type CSSProperties } from 'react';
import { formatTime } from './player-format';

interface SeekBarProps {
  currentTime: number;
  duration: number;
  bufferedEnd: number;
  onSeek: (time: number) => void;
  onScrub: (time: number | null) => void;
}

export function SeekBar({ currentTime, duration, bufferedEnd, onSeek, onScrub }: SeekBarProps) {
  const dragging = useRef(false);
  const [preview, setPreview] = useState<number | null>(null);
  const buffered = duration > 0 ? Math.min(1, bufferedEnd / duration) : 0;
  const endDrag = () => {
    dragging.current = false;
    onScrub(null);
    setPreview(null);
  };

  return (
    <div className="relative min-w-0 flex-1">
      <Slider
        aria-label="播放进度"
        aria-valuetext={formatTime(currentTime)}
        className="playback-progress"
        style={{ '--buffered': `${buffered * 100}%` } as CSSProperties}
        value={currentTime}
        step={0.1}
        max={duration || 1}
        disabled={duration <= 0}
        onPointerDown={() => {
          dragging.current = duration > 0;
        }}
        onPointerMove={(event) => {
          if (dragging.current || duration <= 0) return;
          const { left, width } = event.currentTarget.getBoundingClientRect();
          if (width > 0)
            setPreview(Math.min(1, Math.max(0, (event.clientX - left) / width)) * duration);
        }}
        onPointerLeave={() => {
          if (!dragging.current) setPreview(null);
        }}
        onLostPointerCapture={endDrag}
        onPointerCancel={endDrag}
        onPointerUp={endDrag}
        onValueChange={(time) => {
          if (!dragging.current) return;
          setPreview(time);
          onScrub(time);
        }}
        onValueCommit={onSeek}
        onKeyDown={(event) => {
          if (duration <= 0) return;
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            const delta = event.key === 'ArrowLeft' ? -5 : 5;
            onSeek(Math.max(0, Math.min(duration, currentTime + delta)));
          }
        }}
      />
      {preview !== null && duration > 0 && (
        <div
          aria-hidden
          className="pointer-events-none absolute -top-6 -translate-x-1/2 rounded-chip bg-(--kynthos-tooltip-bg) px-1.5 py-0.5 text-xs tabular-nums text-(--kynthos-tooltip-fg) shadow-overlay"
          style={{ left: `${(preview / duration) * 100}%` }}
        >
          {formatTime(preview)}
        </div>
      )}
    </div>
  );
}

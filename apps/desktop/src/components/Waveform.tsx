import { useEffect, useRef, useState } from "react";
import { formatTimecode } from "../lib/format";

interface Props {
  readonly peaks: ReadonlyArray<number>;
  readonly duration: number;
  readonly currentTime: number;
  readonly playing: boolean;
  readonly tone: "ember" | "volt";
  /** Live playhead position, read once per frame while playing. */
  readonly now: () => number;
  readonly onSeek: (seconds: number) => void;
}

const TONES = { ember: "#ff8f5c", volt: "#4ddcf0" } as const;
const REST = "rgba(255,255,255,0.2)";
const HOVER = "rgba(255,255,255,0.38)";

const draw = (
  canvas: HTMLCanvasElement,
  peaks: ReadonlyArray<number>,
  played: number,
  hover: number | null,
  color: string,
) => {
  const context = canvas.getContext("2d");
  if (context === null) return;
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  if (width === 0 || peaks.length === 0) return;

  const step = width / peaks.length;
  const bar = Math.max(1, Math.min(step - 1, 4));
  const playedX = played * width;
  const hoverX = hover === null ? null : hover * width;
  const paint = (style: string, from: number, to: number) => {
    if (to <= from) return;
    context.save();
    context.beginPath();
    context.rect(from, 0, to - from, height);
    context.clip();
    context.fillStyle = style;
    peaks.forEach((peak, index) => {
      const barHeight = Math.max(2, peak * (height - 2));
      context.fillRect(index * step + (step - bar) / 2, (height - barHeight) / 2, bar, barHeight);
    });
    context.restore();
  };
  paint(REST, 0, width);
  if (hoverX !== null) paint(HOVER, playedX, hoverX);
  paint(color, 0, playedX);
  context.fillStyle = "#ffffff";
  context.fillRect(Math.min(Math.max(0, playedX - 0.75), width - 1.5), 0, 1.5, height);
};

export const Waveform = ({ peaks, duration, currentTime, playing, tone, now, onSeek }: Props) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = canvas.current;
    if (element === null) return;
    const render = (time: number) =>
      draw(element, peaks, duration > 0 ? Math.min(1, time / duration) : 0, hover, TONES[tone]);
    let frame = 0;
    const tick = () => {
      render(now());
      frame = requestAnimationFrame(tick);
    };
    if (playing) tick();
    else render(currentTime);
    const observer = new ResizeObserver(() => render(now()));
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
    // While playing the loop reads `now`, so timeupdate must not restart it.
  }, [peaks, duration, hover, playing, tone, now, playing ? null : currentTime]);

  const fractionAt = (clientX: number): number => {
    const bounds = canvas.current?.getBoundingClientRect();
    if (bounds === undefined || bounds.width === 0) return 0;
    return Math.min(1, Math.max(0, (clientX - bounds.left) / bounds.width));
  };

  return (
    <div className="relative h-11 min-w-0 flex-1">
      <canvas
        ref={canvas}
        className="block size-full touch-none rounded-sm"
        data-testid="waveform"
        data-peaks={peaks.length}
        role="slider"
        tabIndex={duration > 0 ? 0 : -1}
        aria-label="Seek"
        aria-disabled={duration <= 0}
        aria-valuemin={0}
        aria-valuemax={Math.round(duration * 10) / 10}
        aria-valuenow={Math.round(Math.min(currentTime, duration) * 10) / 10}
        aria-valuetext={`${formatTimecode(currentTime)} of ${formatTimecode(duration)}`}
        onPointerDown={(event) => {
          if (duration <= 0 || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          onSeek(fractionAt(event.clientX) * duration);
        }}
        onPointerMove={(event) => {
          if (duration <= 0) return;
          const fraction = fractionAt(event.clientX);
          setHover(fraction);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) onSeek(fraction * duration);
        }}
        onPointerLeave={() => setHover(null)}
        onKeyDown={(event) => {
          if (duration <= 0) return;
          const target = {
            ArrowLeft: currentTime - 2,
            ArrowRight: currentTime + 2,
            Home: 0,
            End: duration,
          }[event.key];
          if (target === undefined) return;
          event.preventDefault();
          onSeek(target);
        }}
      />
      {hover !== null && duration > 0 && (
        <span
          className="num pointer-events-none absolute -top-5 -translate-x-1/2 rounded border border-line-strong bg-raised px-1.5 text-[11px]"
          style={{ left: `${hover * 100}%` }}
        >
          {formatTimecode(hover * duration)}
        </span>
      )}
    </div>
  );
};

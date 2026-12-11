import { useMemo } from "react";
import type { Track } from "../api/schema";
import { seededRandom } from "../lib/random";

interface Props {
  readonly track: Pick<Track, "seed" | "root_id" | "version">;
  readonly className?: string;
}

/**
 * Artwork generated from the seed and lineage. Versions share a composition
 * and shift hue, so siblings read as one family.
 */
export const CoverArt = ({ track, className }: Props) => {
  const { seed, root_id: rootId, version } = track;
  const art = useMemo(() => {
    const random = seededRandom(`${seed}:${rootId}`);
    const hue = Math.round(random() * 360 + (version - 1) * 34) % 360;
    const ground = `oklch(0.24 0.06 ${hue})`;
    const key = `oklch(0.76 0.15 ${(hue + 18) % 360})`;
    const accent = `oklch(0.68 0.13 ${(hue + 150) % 360})`;
    const kind = Math.floor(random() * 4);
    const cx = 18 + random() * 28;
    const cy = 18 + random() * 28;

    const shapes = (() => {
      switch (kind) {
        case 0:
          return Array.from({ length: 7 }, (_, i) => (
            <circle
              key={i}
              cx={cx}
              cy={cy}
              r={5 + i * (4 + random() * 2)}
              fill="none"
              stroke={i % 3 === 1 ? accent : key}
              strokeWidth={0.8 + random() * 2.4}
              opacity={1 - i * 0.1}
            />
          ));
        case 1:
          return Array.from({ length: 11 }, (_, i) => {
            const height = 8 + random() * 46;
            return (
              <rect
                key={i}
                x={4 + i * 5.2}
                y={32 - height / 2}
                width={2.6}
                height={height}
                rx={1.3}
                fill={i % 4 === 2 ? accent : key}
              />
            );
          });
        case 2:
          return Array.from({ length: 6 }, (_, i) => {
            const y = 8 + i * 9;
            const bend = (random() - 0.5) * 30;
            return (
              <path
                key={i}
                d={`M-4 ${y} Q 20 ${y + bend} 32 ${y} T 68 ${y}`}
                fill="none"
                stroke={i % 3 === 0 ? accent : key}
                strokeWidth={1.4 + random() * 2.6}
                opacity={0.55 + random() * 0.45}
              />
            );
          });
        default:
          return Array.from({ length: 16 }, (_, i) => {
            const quarter = Math.floor(random() * 4) * 90;
            const x = (i % 4) * 16;
            const y = Math.floor(i / 4) * 16;
            return (
              <path
                key={i}
                d="M0 0 H16 A16 16 0 0 1 0 16 Z"
                transform={`translate(${x} ${y}) rotate(${quarter} 8 8)`}
                fill={random() > 0.72 ? accent : key}
                opacity={random() > 0.3 ? 0.9 : 0.25}
              />
            );
          });
      }
    })();

    return (
      <>
        <rect width="64" height="64" fill={ground} />
        {shapes}
      </>
    );
  }, [seed, rootId, version]);

  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      {art}
    </svg>
  );
};

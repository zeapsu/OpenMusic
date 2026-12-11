import { Download, LoaderCircle, Pause, Play, Volume1, Volume2, VolumeX } from "lucide-react";
import { useState } from "react";
import type { ApiClient } from "../api/client";
import type { FeatureFlags, Track } from "../api/schema";
import { downloadFile } from "../lib/download";
import { fileNameFor, formatTimecode } from "../lib/format";
import type { AudioPlayer, PlayerState } from "../lib/player";
import { CoverArt } from "./CoverArt";
import { Waveform } from "./Waveform";

interface Props {
  readonly api: Pick<ApiClient, "getAudioUrl" | "getScoreUrl">;
  readonly player: AudioPlayer;
  readonly state: PlayerState;
  readonly tracks: ReadonlyArray<Track>;
  readonly flags: FeatureFlags | null;
  readonly onCompare: (track: Track) => void;
}

const NO_PEAKS: ReadonlyArray<number> = [];

export const PlayerBar = ({ api, player, state, tracks, flags, onCompare }: Props) => {
  const trackA = tracks.find((track) => track.id === state.a) ?? null;
  const trackB = tracks.find((track) => track.id === state.b) ?? null;
  const track = state.active === "b" ? trackB : trackA;
  const duration = state.duration > 0 ? state.duration : (track?.duration_secs ?? 0);
  const siblings =
    trackA === null || flags?.ab_compare === false
      ? []
      : tracks
          .filter((entry) => entry.root_id === trackA.root_id && entry.id !== trackA.id && entry.status === "ready")
          .sort((a, b) => a.version - b.version);

  return (
    <footer
      className="relative flex min-h-[84px] flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-panel px-4 py-2"
      aria-label="Player"
      data-testid="player-bar"
    >
      <div className="flex w-56 min-w-0 items-center gap-3">
        {track === null ? (
          <div className="size-12 shrink-0 rounded-md border border-dashed border-line-strong" />
        ) : (
          <CoverArt track={track} className="size-12 shrink-0 rounded-md" />
        )}
        <div className="min-w-0">
          <p className="truncate font-medium">{track?.title ?? "Nothing loaded"}</p>
          {state.error !== null ? (
            <p role="alert" className="text-[12px] leading-tight text-bad">
              {state.error}
            </p>
          ) : (
            <p className="truncate text-[12px] text-muted">
              {track === null ? (
                "Select a ready track to play it"
              ) : (
                <>
                  <span className="num text-volt">v{track.version}</span> {track.style}
                </>
              )}
            </p>
          )}
        </div>
      </div>

      <button
        type="button"
        aria-label={state.playing ? "Pause" : "Play"}
        disabled={track === null}
        className="grid size-11 shrink-0 place-items-center rounded-full bg-fg text-ink transition-colors hover:bg-white disabled:opacity-25"
        onClick={() => player.toggle()}
      >
        {state.playing && state.loading ? (
          <LoaderCircle size={19} className="animate-spin" aria-hidden="true" />
        ) : state.playing ? (
          <Pause size={19} fill="currentColor" aria-hidden="true" />
        ) : (
          <Play size={19} fill="currentColor" className="ml-0.5" aria-hidden="true" />
        )}
      </button>

      <div className="flex min-w-64 flex-1 items-center gap-3">
        <span className="num w-14 text-right text-[12px]" data-testid="player-time">
          {formatTimecode(Math.min(state.currentTime, duration || state.currentTime))}
        </span>
        <Waveform
          peaks={track?.waveform ?? NO_PEAKS}
          duration={duration}
          currentTime={state.currentTime}
          playing={state.playing}
          tone={state.active === "b" ? "volt" : "ember"}
          now={player.now}
          onSeek={(seconds) => player.seek(seconds)}
        />
        <span className="num w-14 text-[12px] text-muted" data-testid="player-duration">
          {formatTimecode(duration)}
        </span>
      </div>

      {trackA !== null && siblings.length > 0 && (
        <CompareControl player={player} state={state} trackA={trackA} siblings={siblings} onCompare={onCompare} />
      )}

      <VolumeControl volume={state.volume} onChange={(volume) => player.setVolume(volume)} />
      {track !== null && <Downloads key={track.id} api={api} track={track} />}
    </footer>
  );
};

interface CompareProps extends Pick<Props, "player" | "state" | "onCompare"> {
  readonly trackA: Track;
  readonly siblings: ReadonlyArray<Track>;
}

const CompareControl = ({ player, state, trackA, siblings, onCompare }: CompareProps) => {
  // Without a chosen target, compare against the closest earlier version.
  const target =
    siblings.find((track) => track.id === state.b) ??
    siblings.findLast((track) => track.version < trackA.version) ??
    siblings[0];
  if (target === undefined) return null;
  return (
    <div className="flex items-center gap-1.5">
      <div className="segmented" role="radiogroup" aria-label="A/B compare">
        <button
          type="button"
          role="radio"
          aria-checked={state.active === "a"}
          className="num whitespace-nowrap"
          onClick={() => player.switchTo("a")}
        >
          <span className="text-ember">A</span> v{trackA.version}
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={state.active === "b"}
          className="num whitespace-nowrap"
          onClick={() => {
            if (state.b !== target.id) onCompare(target);
            player.switchTo("b");
          }}
        >
          <span className="text-volt">B</span> v{target.version}
        </button>
      </div>
      {siblings.length > 1 && (
        <select
          aria-label="Compare target"
          className="field num !w-auto !px-1.5 !py-1 text-[12px]"
          value={target.id}
          onChange={(event) => {
            const next = siblings.find((track) => track.id === event.target.value);
            if (next !== undefined) onCompare(next);
          }}
        >
          {siblings.map((track) => (
            <option key={track.id} value={track.id}>
              v{track.version}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

const VolumeControl = ({
  volume,
  onChange,
}: {
  readonly volume: number;
  readonly onChange: (volume: number) => void;
}) => {
  const [restore, setRestore] = useState(0.9);
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        className="icon-btn"
        aria-label={volume === 0 ? "Unmute" : "Mute"}
        onClick={() => {
          if (volume > 0) setRestore(volume);
          onChange(volume > 0 ? 0 : restore);
        }}
      >
        <Icon size={16} aria-hidden="true" />
      </button>
      <input
        type="range"
        aria-label="Volume"
        className="w-20"
        min={0}
        max={1}
        step={0.01}
        value={volume}
        style={{ "--fill": `${volume * 100}%` }}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </div>
  );
};

const Downloads = ({ api, track }: { readonly api: Props["api"]; readonly track: Track }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (url: string, nameFor: (contentType: string) => string) => {
    setBusy(true);
    setError(null);
    try {
      await downloadFile(url, nameFor);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Download failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        className="btn num !px-2 !text-[11px]"
        aria-label="Download audio"
        disabled={busy}
        onClick={() =>
          void save(api.getAudioUrl(track.id), (type) =>
            fileNameFor(track.title, track.version, type.includes("flac") ? "flac" : "wav"),
          )
        }
      >
        <Download size={13} aria-hidden="true" /> .wav
      </button>
      <button
        type="button"
        className="btn num !px-2 !text-[11px]"
        aria-label="Download ABC score"
        disabled={busy || (track.abc_score ?? "") === ""}
        onClick={() => void save(api.getScoreUrl(track.id), () => fileNameFor(track.title, track.version, "abc"))}
      >
        <Download size={13} aria-hidden="true" /> .abc
      </button>
      {error !== null && (
        <span
          role="alert"
          className="absolute right-4 top-0 -translate-y-full rounded-t-md border border-line bg-raised px-3 py-1.5 text-[12px] text-bad"
        >
          {error}
        </span>
      )}
    </div>
  );
};

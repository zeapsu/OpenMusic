import { GitBranch, Pause, Play, Search, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Track, TrackStatus } from "../api/schema";
import { formatTime } from "../lib/format";
import { COT_LABELS, STAGES, stageIndex } from "../lib/stages";
import { CoverArt } from "./CoverArt";

type Filter = "all" | "ready" | "active" | "failed";

const FILTERS: ReadonlyArray<{ readonly value: Filter; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "ready", label: "Ready" },
  { value: "active", label: "Rendering" },
  { value: "failed", label: "Failed" },
];

const groupOf = (status: TrackStatus): Filter =>
  status === "ready" || status === "failed" ? status : "active";

interface Props {
  readonly tracks: ReadonlyArray<Track>;
  readonly loaded: boolean;
  readonly loadError: string | null;
  readonly selectedId: string | null;
  readonly playingId: string | null;
  readonly onSelect: (id: string) => void;
  readonly onTogglePlay: (track: Track) => void;
  readonly onBranch: (track: Track) => void;
  readonly onDelete: (track: Track) => Promise<string | null>;
}

const StageProgress = ({ track }: { readonly track: Track }) => {
  const current = stageIndex(track.status);
  return (
    <div className="mt-2">
      <div
        className="flex gap-0.5"
        role="progressbar"
        aria-label={`Rendering ${track.title}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(track.progress * 100)}
        aria-valuetext={track.stage_message}
      >
        {STAGES.map((stage, index) => (
          <span
            key={stage.status}
            className={`h-[3px] flex-1 rounded-full transition-colors duration-300 ${
              index < current ? "bg-ember" : index === current ? "animate-pulse bg-ember" : "bg-white/10"
            }`}
          />
        ))}
      </div>
      <div className="mt-1.5 flex items-baseline justify-between gap-3 text-[11px]">
        <span className="flex min-w-0 gap-2">
          {STAGES.map((stage, index) => (
            <span
              key={stage.status}
              className={index === current ? "text-ember" : index < current ? "text-muted" : "text-faint max-xl:hidden"}
            >
              {stage.label}
            </span>
          ))}
        </span>
        <span className="num text-muted">{Math.round(track.progress * 100)}%</span>
      </div>
    </div>
  );
};

interface CardProps extends Pick<Props, "onSelect" | "onTogglePlay" | "onBranch" | "onDelete"> {
  readonly track: Track;
  readonly selected: boolean;
  readonly playing: boolean;
}

const TrackCard = ({ track, selected, playing, onSelect, onTogglePlay, onBranch, onDelete }: CardProps) => {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = track.status === "ready";

  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);

  const confirmDelete = async () => {
    setDeleting(true);
    const message = await onDelete(track);
    // On success the card unmounts with its track.
    if (message === null) return;
    setDeleting(false);
    setConfirming(false);
    setError(message);
  };

  return (
    <li
      data-testid="track-card"
      data-track-id={track.id}
      data-status={track.status}
      className={`group relative flex gap-3 border-b border-line px-4 py-3 transition-colors ${
        selected ? "bg-raised shadow-[inset_2px_0_0_var(--color-ember)]" : "hover:bg-panel"
      }`}
    >
      <div className="relative size-16 shrink-0 overflow-hidden rounded-md">
        <CoverArt track={track} className="size-full" />
        <button
          type="button"
          aria-label={playing ? `Pause ${track.title}` : `Play ${track.title}`}
          disabled={!ready}
          className={`absolute inset-0 z-10 grid place-items-center bg-black/45 text-white transition-opacity focus-visible:opacity-100 disabled:hidden ${
            playing ? "opacity-100" : "opacity-0 group-hover:opacity-100"
          }`}
          onClick={() => onTogglePlay(track)}
        >
          {playing ? <Pause size={22} fill="currentColor" /> : <Play size={22} fill="currentColor" />}
        </button>
      </div>

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={selected}
            className="min-w-0 truncate text-left text-[14px] font-medium outline-offset-4 before:absolute before:inset-0"
            onClick={() => onSelect(track.id)}
          >
            {track.title}
          </button>
          <span className="num rounded border border-line px-1 text-[11px] text-volt">v{track.version}</span>
          <div className="relative z-10 ml-auto flex items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
            {confirming ? (
              <>
                <button
                  type="button"
                  className="btn !border-bad/50 !px-2 !py-0.5 text-bad"
                  disabled={deleting}
                  onClick={() => void confirmDelete()}
                >
                  {deleting ? "Deleting" : "Delete"}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Keep track"
                  disabled={deleting}
                  onClick={() => setConfirming(false)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Branch ${track.title}`}
                  title="Branch"
                  onClick={() => onBranch(track)}
                >
                  <GitBranch size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Delete ${track.title}`}
                  title="Delete"
                  onClick={() => {
                    setError(null);
                    setConfirming(true);
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </div>

        <p className="truncate text-muted">{track.style}</p>

        {ready ? (
          <p className="mt-1.5 flex items-center gap-2.5 text-[11px] text-muted">
            <span className="rounded border border-line px-1">{COT_LABELS[track.cot]}</span>
            <span>
              <span className="num">{track.bpm ?? "–"}</span> BPM
            </span>
            <span className="num">{formatTime(track.duration_secs)}</span>
          </p>
        ) : track.status === "failed" ? (
          <p className="mt-1.5 text-[12px] text-bad">{track.error ?? "Rendering failed."}</p>
        ) : (
          <StageProgress track={track} />
        )}
        {error !== null && (
          <p role="alert" className="mt-1.5 text-[12px] text-bad">
            {error}
          </p>
        )}
      </div>
    </li>
  );
};

export const SongLibrary = ({ tracks, loaded, loadError, selectedId, playingId, ...actions }: Props) => {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return tracks.filter(
      (track) =>
        (filter === "all" || groupOf(track.status) === filter) &&
        (needle === "" || `${track.title}\n${track.style}\n${track.lyrics}`.toLowerCase().includes(needle)),
    );
  }, [tracks, query, filter]);

  return (
    <section className="flex min-h-0 min-w-0 flex-col" aria-label="Track library">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2">
        <label className="relative min-w-40 flex-1">
          <span className="sr-only">Search tracks</span>
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" aria-hidden="true" />
          <input
            type="search"
            className="field !py-1 !pl-8"
            placeholder="Search title, style or lyrics"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="flex gap-1.5" role="group" aria-label="Filter tracks">
          {FILTERS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className="chip"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {loadError !== null && (
        <p role="alert" className="border-b border-line bg-bad/10 px-4 py-2 text-[12px] text-bad">
          {loadError} Retrying automatically.
        </p>
      )}

      {visible.length > 0 ? (
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {visible.map((track) => (
            <TrackCard
              key={track.id}
              track={track}
              selected={track.id === selectedId}
              playing={track.id === playingId}
              {...actions}
            />
          ))}
        </ul>
      ) : (
        <div className="grid flex-1 place-items-center p-8 text-center text-muted">
          {!loaded ? (
            loadError === null && <p>Loading tracks</p>
          ) : tracks.length === 0 ? (
            <div>
              <p className="text-[15px] text-fg">No tracks yet</p>
              <p className="mt-1">Pick a preset in the composer and generate your first song.</p>
            </div>
          ) : (
            <p>No tracks match this search.</p>
          )}
        </div>
      )}
    </section>
  );
};

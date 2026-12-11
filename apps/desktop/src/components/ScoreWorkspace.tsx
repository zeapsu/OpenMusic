import { ArrowLeftRight, GitBranch, LoaderCircle, RotateCcw } from "lucide-react";
import { Result } from "effect";
import { type Ref, useEffect, useState } from "react";
import { type ApiClient, runApi } from "../api/client";
import {
  type BranchTrackRequest,
  type CotMode,
  EDIT_INSTRUCTION_MAX,
  type FeatureFlags,
  LYRICS_MAX,
  STYLE_MAX,
  type Track,
} from "../api/schema";
import { useAbcValidation } from "../hooks/useAbcValidation";
import { COT_LABELS, isTerminal } from "../lib/stages";
import { hasTerm, toggleTerm } from "../lib/style";
import { AbcEditor } from "./AbcEditor";
import { CoverArt } from "./CoverArt";
import { Segmented } from "./Segmented";
import { ValidationSummary } from "./ValidationSummary";

interface Transform {
  readonly label: string;
  readonly term: string;
  /** Terms the planner cannot apply together with this one. */
  readonly replaces?: string;
}

const TEMPO_MAX = 400;

/**
 * "+16" is resolved against the score, so the target tempo is visible and within
 * the ABC limit. Without a score yet, the planner applies the relative change.
 */
const transformsFor = (bpm: number | null): ReadonlyArray<Transform> => [
  { label: "Jazz Reharmonize", term: "reharmonize to jazz" },
  { label: "Transpose +2", term: "transpose +2", replaces: "transpose -2" },
  { label: "Transpose -2", term: "transpose -2", replaces: "transpose +2" },
  { label: "Faster +16 BPM", term: bpm === null ? "+16 BPM" : `${Math.min(TEMPO_MAX, Math.round(bpm) + 16)} BPM` },
  { label: "Shift to Minor", term: "shift to minor" },
];

const toggleTransform = (instruction: string, { term, replaces }: Transform): string => {
  const base = replaces !== undefined && hasTerm(instruction, replaces) ? toggleTerm(instruction, replaces) : instruction;
  return toggleTerm(base, term);
};

/** Unsaved edits for one track; absent fields still follow the server copy. */
interface Draft {
  readonly cot?: CotMode;
  readonly abc?: string;
  readonly style?: string;
  readonly lyrics?: string;
  readonly instruction?: string;
}

interface Props {
  readonly api: Pick<ApiClient, "branchTrack" | "validateAbc">;
  readonly track: Track | null;
  readonly lineage: ReadonlyArray<Track>;
  readonly flags: FeatureFlags | null;
  /** Tracks loaded on player decks A and B. */
  readonly deckA: string | null;
  readonly deckB: string | null;
  readonly instructionRef: Ref<HTMLInputElement>;
  readonly onSelect: (id: string) => void;
  readonly onCompare: (track: Track) => void;
  readonly onBranched: (track: Track) => void;
}

const changed = (draft: string | undefined, original: string | null): string | undefined =>
  draft !== undefined && draft !== (original ?? "") && draft.trim() !== "" ? draft : undefined;

const PLAN_OPTIONS = (["off", "full", "melody"] as const).map((value) => ({ value, label: COT_LABELS[value] }));

export const ScoreWorkspace = (props: Props) => {
  const [drafts, setDrafts] = useState<Readonly<Record<string, Draft>>>({});
  const { track } = props;

  return (
    <section
      id="score-studio"
      className="flex min-h-0 flex-col border-line bg-panel lg:border-l"
      aria-label="Score Studio"
    >
      {track === null ? (
        <div className="grid min-h-40 flex-1 place-items-center p-8 text-center text-muted">
          <div>
            <p className="text-[15px] text-fg">Score Studio</p>
            <p className="mt-1">Select a track to edit its ABC score and branch new versions.</p>
          </div>
        </div>
      ) : (
        <Workspace
          {...props}
          key={track.id}
          track={track}
          draft={drafts[track.id] ?? {}}
          setDraft={(draft) => setDrafts((all) => ({ ...all, [track.id]: draft }))}
        />
      )}
    </section>
  );
};

interface WorkspaceProps extends Props {
  readonly track: Track;
  readonly draft: Draft;
  readonly setDraft: (draft: Draft) => void;
}

const Workspace = ({
  api,
  track,
  lineage,
  flags,
  deckA,
  deckB,
  instructionRef,
  draft,
  setDraft,
  onSelect,
  onCompare,
  onBranched,
}: WorkspaceProps) => {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Planning mode of the next version, not of this one. */
  const cot = draft.cot ?? track.cot;
  const direct = cot === "off";
  const abc = direct ? "" : (draft.abc ?? track.abc_score ?? "");
  const validation = useAbcValidation(api, abc);
  const result = validation.status === "done" ? validation.result : null;
  const chords = result?.valid ? result.chords : track.chords;

  // Instructions edit the symbolic score, which direct generation does not have.
  const agentic = flags?.agentic_edit !== false && !direct;
  const compare = flags?.ab_compare !== false;
  const instruction = agentic ? (draft.instruction ?? "") : "";
  const nextVersion = Math.max(track.version, ...lineage.map((entry) => entry.version)) + 1;

  const edits = {
    cot: cot === track.cot ? undefined : cot,
    abc: direct ? undefined : changed(draft.abc, track.abc_score),
    style: changed(draft.style, track.style),
    lyrics: changed(draft.lyrics, track.lyrics),
    instruction: instruction.trim() === "" ? undefined : instruction.trim(),
  };

  const chordsStale = edits.abc !== undefined && result?.valid !== true;

  const problem = (() => {
    if (!isTerminal(track)) return "This version is still rendering.";
    if (!direct && draft.abc?.trim() === "" && (track.abc_score ?? "") !== "")
      return "The score is empty. Revert or write a new one.";
    if (draft.style?.trim() === "") return "Style cannot be empty.";
    if (draft.lyrics?.trim() === "") return "Lyrics cannot be empty.";
    if (Object.values(edits).every((edit) => edit === undefined)) {
      if (direct) return "Edit the style or lyrics, or plan a score, to branch.";
      return agentic
        ? "Edit the score, style or lyrics, or add an instruction."
        : "Edit the score, style or lyrics to branch.";
    }
    if (edits.instruction !== undefined && edits.instruction.length > EDIT_INSTRUCTION_MAX) {
      return `Instruction is over ${EDIT_INSTRUCTION_MAX} characters.`;
    }
    if (edits.abc !== undefined) {
      if (validation.status === "checking") return "Checking the score.";
      if (result !== null && !result.valid) return "Fix the score errors to continue.";
    }
    return null;
  })();

  const scorePlaceholder = !isTerminal(track)
    ? "Waiting for symbolic planning"
    : track.cot === "off"
      ? "Leave empty to plan a score"
      : "No score for this version";

  const submit = async () => {
    if (problem !== null || submitting) return;
    setSubmitting(true);
    setError(null);
    const request: BranchTrackRequest = {
      ...(edits.cot === undefined ? {} : { cot: edits.cot }),
      ...(edits.abc === undefined ? {} : { abc_score: edits.abc }),
      ...(edits.style === undefined ? {} : { style: edits.style.trim() }),
      ...(edits.lyrics === undefined ? {} : { lyrics: edits.lyrics }),
      ...(edits.instruction === undefined ? {} : { edit_instruction: edits.instruction }),
    };
    const response = await runApi(api.branchTrack(track.id, request));
    setSubmitting(false);
    if (response === null) return;
    if (Result.isSuccess(response)) {
      setDraft({});
      onBranched(response.success.track);
    } else {
      setError(response.failure.message);
    }
  };

  // A failed attempt's message no longer applies once the edits change.
  useEffect(() => setError(null), [draft]);

  return (
    <>
      <div className="pane-title">
        <span className="min-w-0 truncate">
          {track.title} <span className="num font-normal text-volt">v{track.version}</span>
        </span>
        <span className="shrink-0 text-[11px] font-normal text-muted">
          {COT_LABELS[track.cot]}, seed <span className="num">{track.seed}</span>
        </span>
      </div>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3.5">
        {track.cot === "off" && (
          <div className="space-y-2 rounded-md border border-line bg-raised p-3" data-testid="direct-generation">
            <p>Direct generation — no symbolic ABC score</p>
            <p className="text-[12px] text-muted">
              {direct
                ? "This version is rendered straight from its style and lyrics. Plan a score to edit the next one."
                : "The next version gets a score, planned from its style and lyrics unless you write one below."}
            </p>
            <Segmented
              label="Plan the next version"
              options={PLAN_OPTIONS}
              value={cot}
              onChange={(next) => setDraft({ ...draft, cot: next })}
            />
          </div>
        )}

        {!direct && (
          <div className="space-y-2">
            <div className="flex min-h-7 items-center justify-between">
              <label className="label" htmlFor="abc-score">
                ABC score
              </label>
              {edits.abc !== undefined && (
                <button
                  type="button"
                  className="btn !px-2 !py-0.5 !text-[11px]"
                  onClick={() => {
                    const { abc: _discarded, ...rest } = draft;
                    setDraft(rest);
                  }}
                >
                  <RotateCcw size={12} aria-hidden="true" /> Revert score
                </button>
              )}
            </div>
            <AbcEditor
              id="abc-score"
              label="ABC score"
              className="h-48"
              value={abc}
              readOnly={!isTerminal(track)}
              onChange={(next) => setDraft({ ...draft, abc: next })}
              errors={result?.errors ?? []}
              placeholder={scorePlaceholder}
            />
            <ValidationSummary validation={validation} />
          </div>
        )}

        {chords.length > 0 && (
          <div>
            <h2 className="label mb-1.5">Chord progression</h2>
            <ol
              className={`flex max-h-24 flex-wrap gap-1 overflow-y-auto ${chordsStale ? "opacity-40" : ""}`}
              data-testid="chord-timeline"
              title={chordsStale ? "From the saved score" : undefined}
            >
              {chords.map((chord, index) => (
                <li
                  key={index}
                  className="num rounded border border-ember/30 bg-ember/10 px-1.5 py-0.5 text-[12px] text-ember"
                >
                  {chord}
                </li>
              ))}
            </ol>
          </div>
        )}

        <form
          className="space-y-3 rounded-lg border border-line bg-raised p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <h2 className="text-[13px] font-semibold">Branch a new version</h2>
          {agentic && (
            <div>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {transformsFor(result?.bpm ?? track.bpm).map((transform) => (
                  <button
                    key={transform.label}
                    type="button"
                    className="chip"
                    aria-pressed={hasTerm(instruction, transform.term)}
                    onClick={() => setDraft({ ...draft, instruction: toggleTransform(instruction, transform) })}
                  >
                    {transform.label}
                  </button>
                ))}
              </div>
              <label className="block">
                <span className="label mb-1.5 block">Edit instruction</span>
                <input
                  ref={instructionRef}
                  className="field"
                  value={draft.instruction ?? ""}
                  maxLength={EDIT_INSTRUCTION_MAX}
                  placeholder="Reharmonize to jazz and transpose +2"
                  onChange={(event) => setDraft({ ...draft, instruction: event.target.value })}
                />
              </label>
              {edits.abc !== undefined && edits.instruction !== undefined && (
                <p className="mt-1.5 text-[12px] text-muted">
                  Your edited score is rendered as written. Revert it to let the planner apply the instruction.
                </p>
              )}
            </div>
          )}
          <label className="block">
            <span className="label mb-1.5 block">Target style</span>
            <textarea
              className="field min-h-14 resize-y"
              maxLength={STYLE_MAX}
              value={draft.style ?? track.style}
              onChange={(event) => setDraft({ ...draft, style: event.target.value })}
            />
          </label>
          <details>
            <summary className="label">Lyrics</summary>
            <textarea
              aria-label="Branch lyrics"
              className="field mt-1.5 min-h-28 resize-y"
              maxLength={LYRICS_MAX}
              value={draft.lyrics ?? track.lyrics}
              onChange={(event) => setDraft({ ...draft, lyrics: event.target.value })}
            />
          </details>
          {error !== null ? (
            <p role="alert" className="text-[12px] text-bad">
              {error}
            </p>
          ) : (
            problem !== null && <p className="text-[12px] text-muted">{problem}</p>
          )}
          <button type="submit" className="btn btn-primary w-full" disabled={problem !== null || submitting}>
            {submitting ? (
              <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
            ) : (
              <GitBranch size={15} aria-hidden="true" />
            )}
            {submitting ? "Submitting" : `Branch & Render v${nextVersion}`}
          </button>
        </form>

        <Lineage
          lineage={lineage}
          selectedId={track.id}
          deckA={deckA}
          deckB={deckB}
          compare={compare}
          onSelect={onSelect}
          onCompare={onCompare}
        />
      </div>
    </>
  );
};

interface LineageProps extends Pick<Props, "lineage" | "deckA" | "deckB" | "onSelect" | "onCompare"> {
  readonly selectedId: string;
  readonly compare: boolean;
}

const depthOf = (track: Track, byId: ReadonlyMap<string, Track>): number => {
  let depth = 0;
  let parent = track.parent_id === null ? undefined : byId.get(track.parent_id);
  // Bounded by the lineage size, so malformed parent cycles cannot hang the UI.
  while (parent !== undefined && depth < byId.size) {
    depth += 1;
    parent = parent.parent_id === null ? undefined : byId.get(parent.parent_id);
  }
  return depth;
};

/** Depth-first, so each branch sits directly under its parent. */
const inTreeOrder = (lineage: ReadonlyArray<Track>): ReadonlyArray<Track> => {
  const ids = new Set(lineage.map((track) => track.id));
  const ordered: Track[] = [];
  const seen = new Set<string>();
  const visit = (track: Track) => {
    if (seen.has(track.id)) return;
    seen.add(track.id);
    ordered.push(track);
    for (const child of lineage) if (child.parent_id === track.id) visit(child);
  };
  for (const track of lineage) if (track.parent_id === null || !ids.has(track.parent_id)) visit(track);
  for (const track of lineage) visit(track);
  return ordered;
};

const Lineage = ({ lineage, selectedId, deckA, deckB, compare, onSelect, onCompare }: LineageProps) => {
  const byId = new Map(lineage.map((track) => [track.id, track]));
  return (
    <div>
      <h2 className="label mb-1.5">Version lineage</h2>
      <ol data-testid="version-lineage">
        {inTreeOrder(lineage).map((track) => {
          const depth = depthOf(track, byId);
          const selected = track.id === selectedId;
          return (
            <li
              key={track.id}
              data-testid={`lineage-v${track.version}`}
              data-status={track.status}
              className={`relative flex items-center gap-2.5 rounded-md px-2 py-1.5 ${selected ? "bg-hover" : "hover:bg-raised"}`}
              style={{ marginLeft: Math.min(depth, 5) * 16 }}
            >
              {depth > 0 && (
                <span
                  className="absolute -left-2 top-0 h-1/2 w-2 rounded-bl border-b border-l border-line-strong"
                  aria-hidden="true"
                />
              )}
              <CoverArt track={track} className="size-7 shrink-0 rounded" />
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                className="min-w-0 flex-1 truncate text-left"
                onClick={() => onSelect(track.id)}
              >
                <span className="num mr-2 text-volt">v{track.version}</span>
                {track.title}
              </button>
              {track.status !== "ready" ? (
                <span className={`text-[11px] ${track.status === "failed" ? "text-bad" : "text-ember"}`}>
                  {track.status === "failed" ? "Failed" : `${Math.round(track.progress * 100)}%`}
                </span>
              ) : (
                compare &&
                (track.id === deckA || lineage.length < 2 ? (
                  track.id === deckA && <span className="px-2 text-[11px] text-ember">A</span>
                ) : (
                  <button
                    type="button"
                    className="chip inline-flex items-center gap-1"
                    aria-pressed={track.id === deckB}
                    aria-label={`Compare with v${track.version}`}
                    onClick={() => onCompare(track)}
                  >
                    <ArrowLeftRight size={11} aria-hidden="true" /> {track.id === deckB ? "B" : "Compare"}
                  </button>
                ))
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
};

import { Dices, LoaderCircle, Sparkles } from "lucide-react";
import { Result } from "effect";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type ApiClient, runApi } from "../api/client";
import {
  type CotMode,
  type FeatureFlags,
  LYRICS_MAX,
  type Preset,
  STYLE_MAX,
  TITLE_MAX,
  type Track,
} from "../api/schema";
import { useAbcValidation } from "../hooks/useAbcValidation";
import { MAX_SEED, randomSeed } from "../lib/format";
import { COT_LABELS } from "../lib/stages";
import { bpmFromStyle, hasTerm, SECTION_TAGS, STYLE_CHIPS, toggleTerm, withBpm } from "../lib/style";
import { AbcEditor } from "./AbcEditor";
import { BpmInput } from "./BpmInput";
import { Segmented } from "./Segmented";
import { ValidationSummary } from "./ValidationSummary";

const CFG_MIN = 0.5;
const CFG_MAX = 3;

type Mode = "create" | "cover" | "edit";

interface Props {
  readonly api: Pick<ApiClient, "generateTrack" | "validateAbc">;
  readonly presets: ReadonlyArray<Preset>;
  readonly flags: FeatureFlags | null;
  readonly selectedTrack: Track | null;
  readonly onGenerated: (track: Track) => void;
  readonly onOpenScore: () => void;
}

const COT_OPTIONS = (["full", "melody", "off"] as const).map((value) => ({ value, label: COT_LABELS[value] }));

export const CreatePanel = ({ api, presets, flags, selectedTrack, onGenerated, onOpenScore }: Props) => {
  const [mode, setMode] = useState<Mode>("create");
  const [presetId, setPresetId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [style, setStyle] = useState("");
  const [lyrics, setLyrics] = useState("");
  const [melody, setMelody] = useState("");
  const [cot, setCot] = useState<CotMode>("full");
  const [cfgScale, setCfgScale] = useState(1);
  const [seed, setSeed] = useState(() => String(randomSeed()));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lyricsRef = useRef<HTMLTextAreaElement>(null);

  const isCover = mode === "cover";
  /** Direct generation has no symbolic plan, so a melody is never sent with it. */
  const usesMelody = isCover && cot !== "off";
  const validation = useAbcValidation(api, usesMelody ? melody : "");
  const coverEnabled = flags?.cover_mode !== false;
  const bpm = bpmFromStyle(style);

  const changeMode = (next: Mode) => {
    setMode(next);
    setError(null);
    if (next === "cover") setCot("melody");
    else if (next === "create" && isCover) setCot("full");
  };

  const applyPreset = (preset: Preset) => {
    setPresetId(preset.id);
    setTitle(preset.name);
    setStyle(withBpm(preset.style, preset.bpm));
    setLyrics(preset.lyrics);
    // A cover keeps following the supplied melody.
    if (!isCover) setCot(preset.cot);
    if (mode === "edit") setMode("create");
    setError(null);
  };

  const insertSection = (tag: string) => {
    const start = lyricsRef.current?.selectionStart ?? lyrics.length;
    const end = lyricsRef.current?.selectionEnd ?? lyrics.length;
    const before = lyrics.slice(0, start);
    const lead = before === "" || before.endsWith("\n") ? "" : "\n";
    const inserted = `${before}${lead}${tag}\n`;
    // Synchronous, so typing right after the click cannot race the caret move.
    flushSync(() => setLyrics(inserted + lyrics.slice(end)));
    lyricsRef.current?.focus();
    lyricsRef.current?.setSelectionRange(inserted.length, inserted.length);
  };

  const seedValue = /^\d+$/.test(seed) ? Number(seed) : Number.NaN;
  const seedValid = seedValue <= MAX_SEED;

  const problem = (() => {
    if (title.trim().length > TITLE_MAX) return `Title is over ${TITLE_MAX} characters.`;
    if (style.trim() === "") return "Describe a style to continue.";
    if (style.length > STYLE_MAX) return `Style is over ${STYLE_MAX} characters.`;
    if (lyrics.trim() === "") return "Add lyrics to continue.";
    if (lyrics.length > LYRICS_MAX) return `Lyrics are over ${LYRICS_MAX} characters.`;
    if (!seedValid) return `Seed must be a whole number up to ${MAX_SEED}.`;
    if (isCover && !coverEnabled) return "Cover mode is turned off on this server.";
    if (usesMelody) {
      if (melody.trim() === "") return "Paste an ABC melody to cover.";
      if (validation.status === "checking") return "Checking the melody.";
      if (validation.status === "done" && !validation.result.valid) return "Fix the melody score to continue.";
    }
    return null;
  })();

  const submit = async () => {
    if (problem !== null || submitting || mode === "edit") return;
    setSubmitting(true);
    setError(null);
    const trimmedTitle = title.trim();
    const result = await runApi(
      api.generateTrack({
        ...(trimmedTitle === "" ? {} : { title: trimmedTitle }),
        mode,
        style: style.trim(),
        lyrics: lyrics.trim(),
        cot,
        cfg_scale: cfgScale,
        seed: seedValue,
        abc_score: usesMelody ? melody : null,
      }),
    );
    setSubmitting(false);
    if (result === null) return;
    if (Result.isSuccess(result)) onGenerated(result.success.track);
    else setError(result.failure.message);
  };

  return (
    <section className="flex min-h-0 flex-col border-line bg-panel lg:border-r" aria-label="Composer">
      <div className="border-b border-line p-3">
        <Segmented
          label="Mode"
          value={mode}
          onChange={changeMode}
          options={[
            { value: "create", label: "Create" },
            {
              value: "cover",
              label: "Cover",
              disabled: !coverEnabled,
              ...(coverEnabled ? {} : { title: "Turned off on this server" }),
            },
            { value: "edit", label: "Edit" },
          ]}
        />
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3.5">
        {presets.length > 0 && (
          <div>
            <h2 className="label mb-1.5">YuE2 presets</h2>
            <div className="-mx-3.5 flex snap-x gap-2 overflow-x-auto px-3.5 pb-1.5" data-testid="preset-strip">
              {presets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={preset.id === presetId}
                  title={preset.description}
                  className="w-36 shrink-0 snap-start scroll-ml-3.5 rounded-md border border-line bg-raised p-2.5 text-left transition-colors hover:border-line-strong aria-pressed:border-ember/60"
                  onClick={() => applyPreset(preset)}
                >
                  <span className="block truncate text-[12px] font-medium">{preset.name}</span>
                  <span className="mt-0.5 block text-[11px] text-muted">
                    <span className="num">{preset.bpm}</span> BPM, {COT_LABELS[preset.cot]}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {mode === "edit" ? (
          <div className="rounded-md border border-line bg-raised p-3.5">
            {selectedTrack === null ? (
              <p className="text-muted">
                Select a track in the library. Its score opens in the Score Studio, where you can change it and render a
                new version.
              </p>
            ) : (
              <>
                <p>
                  <span className="font-medium">{selectedTrack.title}</span>{" "}
                  <span className="num text-muted">v{selectedTrack.version}</span>
                </p>
                <p className="mt-1 text-muted">
                  Change its score, style or lyrics in the Score Studio, then branch it into a new version.
                </p>
                <button type="button" className="btn mt-3" onClick={onOpenScore}>
                  Open in Score Studio
                </button>
              </>
            )}
          </div>
        ) : (
          <>
            <label className="block">
              <span className="label mb-1.5 block">Title (optional)</span>
              <input
                className="field"
                value={title}
                maxLength={TITLE_MAX}
                placeholder="Untitled song"
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>

            {isCover && !usesMelody && (
              <p role="status" className="rounded-md border border-line bg-raised p-3 text-muted">
                Direct generation uses no symbolic score, so the melody is not sent. Choose Melody Only or Full Score to
                follow a melody.
              </p>
            )}

            {usesMelody && (
              <div className="space-y-2">
                <label className="label block" htmlFor="cover-melody">
                  ABC melody
                </label>
                <AbcEditor
                  id="cover-melody"
                  label="ABC melody"
                  className="h-40"
                  value={melody}
                  onChange={setMelody}
                  errors={validation.status === "done" ? validation.result.errors : []}
                  placeholder={"X:1\nM:4/4\nL:1/8\nQ:1/4=92\nK:C\nE2 G2 c2 G2 |"}
                />
                <ValidationSummary validation={validation} />
              </div>
            )}

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="label" htmlFor="style-prompt">
                  Style prompt
                </label>
                <label className="flex items-center gap-1.5">
                  <span className="label">BPM</span>
                  <BpmInput value={bpm} onChange={(next) => setStyle(withBpm(style, next))} />
                </label>
              </div>
              <textarea
                id="style-prompt"
                className="field min-h-20 resize-y"
                value={style}
                maxLength={STYLE_MAX}
                placeholder="Warm piano pop, expressive female voice, 92 BPM"
                onChange={(event) => setStyle(event.target.value)}
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {STYLE_CHIPS.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="chip"
                    aria-pressed={hasTerm(style, chip)}
                    onClick={() => setStyle(toggleTerm(style, chip))}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="label" htmlFor="lyrics">
                  Lyrics
                </label>
                <span className="num text-[11px] text-faint">
                  {lyrics.length}/{LYRICS_MAX}
                </span>
              </div>
              <textarea
                id="lyrics"
                ref={lyricsRef}
                className="field min-h-40 resize-y"
                value={lyrics}
                maxLength={LYRICS_MAX}
                placeholder={"[Verse]\nNeon fades along the lane"}
                onChange={(event) => setLyrics(event.target.value)}
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {SECTION_TAGS.map((tag) => (
                  <button key={tag} type="button" className="chip num" onClick={() => insertSection(tag)}>
                    {tag}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <span className="label mb-1.5 block">Symbolic planning</span>
              <Segmented label="Symbolic planning" options={COT_OPTIONS} value={cot} onChange={setCot} />
            </div>

            <div className="grid grid-cols-[1fr_auto] gap-4">
              <label className="block">
                <span className="label flex justify-between">
                  CFG scale <span className="num text-fg">{cfgScale.toFixed(2)}</span>
                </span>
                <input
                  type="range"
                  aria-label="CFG scale"
                  className="mt-2 w-full"
                  min={CFG_MIN}
                  max={CFG_MAX}
                  step={0.05}
                  value={cfgScale}
                  style={{ "--fill": `${((cfgScale - CFG_MIN) / (CFG_MAX - CFG_MIN)) * 100}%` }}
                  onChange={(event) => setCfgScale(event.target.valueAsNumber)}
                />
              </label>
              <div>
                <label className="label block" htmlFor="seed">
                  Seed
                </label>
                <div className="mt-1 flex items-center gap-1">
                  <input
                    id="seed"
                    className="field num !w-28 !py-1"
                    inputMode="numeric"
                    aria-invalid={!seedValid}
                    value={seed}
                    onChange={(event) => setSeed(event.target.value.trim())}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Randomize seed"
                    title="Randomize seed"
                    onClick={() => setSeed(String(randomSeed()))}
                  >
                    <Dices size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {mode !== "edit" && (
        <div className="border-t border-line p-3.5">
          {error !== null ? (
            <p role="alert" className="mb-2 text-[12px] text-bad">
              {error}
            </p>
          ) : (
            problem !== null && <p className="mb-2 text-[12px] text-muted">{problem}</p>
          )}
          <button
            type="button"
            className="btn btn-primary w-full"
            disabled={problem !== null || submitting}
            onClick={() => void submit()}
          >
            {submitting ? (
              <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            {submitting ? "Submitting" : "Generate Song"}
          </button>
        </div>
      )}
    </section>
  );
};

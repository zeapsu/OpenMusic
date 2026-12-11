import { Schema } from "effect";

/** Effect Schema mirror of docs/api-contract.md. Change both together. */

const UnitInterval = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const NonNegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Id = Schema.String.check(Schema.isMinLength(1));

export const CotMode = Schema.Literals(["full", "melody", "off"]);
export type CotMode = typeof CotMode.Type;

export const TrackStatus = Schema.Literals([
  "queued",
  "planning",
  "semantic",
  "synthesizing",
  "decoding",
  "ready",
  "failed",
]);
export type TrackStatus = typeof TrackStatus.Type;

export const GenerationMode = Schema.Literals(["create", "cover", "edit"]);
export type GenerationMode = typeof GenerationMode.Type;

export const Track = Schema.Struct({
  id: Id,
  parent_id: Schema.NullOr(Id),
  root_id: Id,
  version: PositiveInt,
  title: Schema.String,
  mode: GenerationMode,
  status: TrackStatus,
  stage_message: Schema.String,
  progress: UnitInterval,
  style: Schema.String,
  lyrics: Schema.String,
  abc_score: Schema.NullOr(Schema.String),
  chords: Schema.Array(Schema.String),
  cot: CotMode,
  cfg_scale: Schema.Finite,
  // u64 on the server: above 2^53 it loses precision but must still decode.
  seed: NonNegative,
  bpm: Schema.NullOr(NonNegative),
  duration_secs: Schema.NullOr(NonNegative),
  sample_rate: Schema.NullOr(NonNegative),
  engine: Schema.String,
  audio_url: Schema.NullOr(Schema.String),
  waveform: Schema.Array(UnitInterval),
  error: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
});
export type Track = typeof Track.Type;

export const FeatureFlags = Schema.Struct({
  agentic_edit: Schema.Boolean,
  cover_mode: Schema.Boolean,
  ab_compare: Schema.Boolean,
  yue2_remote: Schema.Boolean,
});
export type FeatureFlags = typeof FeatureFlags.Type;

export const HealthResponse = Schema.Struct({
  status: Schema.String,
  version: Schema.String,
  engine: Schema.Struct({
    active: Schema.String,
    yue2_configured: Schema.Boolean,
    yue2_reachable: Schema.Boolean,
    yue2_url: Schema.NullOr(Schema.String),
  }),
  feature_flags: FeatureFlags,
});
export type HealthResponse = typeof HealthResponse.Type;

export const Preset = Schema.Struct({
  id: Id,
  name: Schema.String,
  description: Schema.String,
  style: Schema.String,
  lyrics: Schema.String,
  cot: CotMode,
  bpm: NonNegative,
  tags: Schema.Array(Schema.String),
});
export type Preset = typeof Preset.Type;

export const PresetsResponse = Schema.Struct({ presets: Schema.Array(Preset) });
export type PresetsResponse = typeof PresetsResponse.Type;

export const TracksResponse = Schema.Struct({ tracks: Schema.Array(Track) });
export type TracksResponse = typeof TracksResponse.Type;

export const TrackResponse = Schema.Struct({ track: Track });
export type TrackResponse = typeof TrackResponse.Type;

export const TrackDetailResponse = Schema.Struct({
  track: Track,
  lineage: Schema.Array(Track),
});
export type TrackDetailResponse = typeof TrackDetailResponse.Type;

export const ValidateAbcResponse = Schema.Struct({
  valid: Schema.Boolean,
  bpm: Schema.NullOr(NonNegative),
  key: Schema.NullOr(Schema.String),
  meter: Schema.NullOr(Schema.String),
  note_count: NonNegative,
  chords: Schema.Array(Schema.String),
  estimated_duration_secs: Schema.NullOr(NonNegative),
  errors: Schema.Array(Schema.String),
});
export type ValidateAbcResponse = typeof ValidateAbcResponse.Type;

export const TrackUpdateEvent = Schema.Struct({ track: Track });
export type TrackUpdateEvent = typeof TrackUpdateEvent.Type;

export const TrackDeletedEvent = Schema.Struct({ id: Id });
export type TrackDeletedEvent = typeof TrackDeletedEvent.Type;

export const ResyncEvent = Schema.Struct({ reason: Schema.String });
export type ResyncEvent = typeof ResyncEvent.Type;

/** Request limits from the contract. The server counts code points. */
export const TITLE_MAX = 200;
export const STYLE_MAX = 1000;
export const LYRICS_MAX = 8000;
export const EDIT_INSTRUCTION_MAX = 1000;

const limited = (name: string, max: number) =>
  Schema.String.check(Schema.isMaxCodePoints(max, { message: `${name} must be at most ${max} characters.` }));
const requiredText = (name: string, max: number) =>
  limited(name, max).check(Schema.makeFilter((text) => text.trim() !== "" || `${name} must not be empty.`));

const Title = limited("Title", TITLE_MAX);
const Style = requiredText("Style", STYLE_MAX);
const Lyrics = requiredText("Lyrics", LYRICS_MAX);
const CfgScale = Schema.Finite.check(
  Schema.isBetween({ minimum: 0.5, maximum: 5 }, { message: "CFG scale must be between 0.5 and 5." }),
);
const Seed = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0, { message: "Seed must be a non-negative whole number." }),
);

const directHasNoScore = Schema.makeFilter(
  (request: { readonly cot?: CotMode; readonly abc_score?: string | null }) =>
    request.cot !== "off" ||
    (request.abc_score ?? "").trim() === "" ||
    "Direct generation cannot be combined with an ABC score.",
);

export const GenerateTrackRequest = Schema.Struct({
  title: Schema.optionalKey(Title),
  mode: Schema.Literals(["create", "cover"]),
  style: Style,
  lyrics: Lyrics,
  cot: CotMode,
  cfg_scale: CfgScale,
  seed: Seed,
  abc_score: Schema.NullOr(Schema.String),
}).check(directHasNoScore);
export type GenerateTrackRequest = typeof GenerateTrackRequest.Type;

export const BranchTrackRequest = Schema.Struct({
  title: Schema.optionalKey(Title),
  style: Schema.optionalKey(Style),
  lyrics: Schema.optionalKey(Lyrics),
  abc_score: Schema.optionalKey(Schema.String),
  cot: Schema.optionalKey(CotMode),
  cfg_scale: Schema.optionalKey(CfgScale),
  seed: Schema.optionalKey(Seed),
  edit_instruction: Schema.optionalKey(limited("Edit instruction", EDIT_INSTRUCTION_MAX)),
}).check(directHasNoScore);
export type BranchTrackRequest = typeof BranchTrackRequest.Type;

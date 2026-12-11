import { Exit, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { HEALTH, makeTrack, PRESET, VALID } from "../test/fixtures";
import {
  BranchTrackRequest,
  EDIT_INSTRUCTION_MAX,
  GenerateTrackRequest,
  HealthResponse,
  PresetsResponse,
  ResyncEvent,
  TITLE_MAX,
  Track,
  TrackDeletedEvent,
  TrackDetailResponse,
  TracksResponse,
  TrackUpdateEvent,
  ValidateAbcResponse,
} from "./schema";

const accepts = (schema: Schema.ConstraintDecoder<unknown>, value: unknown) =>
  Exit.isSuccess(Schema.decodeUnknownExit(schema)(value));

describe("wire schemas accept contract payloads", () => {
  const track = makeTrack();
  it.each<[string, Schema.ConstraintDecoder<unknown>, unknown]>([
    ["Track", Track, track],
    ["HealthResponse", HealthResponse, HEALTH],
    ["PresetsResponse", PresetsResponse, { presets: [PRESET] }],
    ["TracksResponse", TracksResponse, { tracks: [track] }],
    ["TrackDetailResponse", TrackDetailResponse, { track, lineage: [track] }],
    ["ValidateAbcResponse", ValidateAbcResponse, VALID],
    ["TrackUpdateEvent", TrackUpdateEvent, { track }],
    ["TrackDeletedEvent", TrackDeletedEvent, { id: "trk_1" }],
    ["ResyncEvent", ResyncEvent, { reason: "lagged" }],
  ])("%s", (_name, schema, value) => {
    expect(Schema.decodeUnknownSync(schema)(value)).toEqual(value);
  });

  it("accepts every nullable field of a queued track", () => {
    const queued = makeTrack({
      status: "queued",
      progress: 0,
      abc_score: null,
      chords: [],
      bpm: null,
      duration_secs: null,
      sample_rate: null,
      audio_url: null,
      waveform: [],
    });
    expect(accepts(Track, queued)).toBe(true);
  });

  it("accepts a u64 seed beyond Number.MAX_SAFE_INTEGER", () => {
    expect(accepts(Track, { ...track, seed: 18446744073709551615 })).toBe(true);
  });
});

describe("wire schemas reject malformed payloads", () => {
  const { root_id: _omitted, ...withoutRoot } = makeTrack();
  it.each<[string, unknown]>([
    ["unknown status", { ...makeTrack(), status: "done" }],
    ["unknown cot", { ...makeTrack(), cot: "none" }],
    ["unknown mode", { ...makeTrack(), mode: "remix" }],
    ["missing root_id", withoutRoot],
    ["string bpm", { ...makeTrack(), bpm: "92" }],
    ["undefined abc_score", { ...makeTrack(), abc_score: undefined }],
    ["progress above 1", { ...makeTrack(), progress: 1.2 }],
    ["waveform with a non-number", { ...makeTrack(), waveform: [0.1, "x"] }],
    ["version 0", { ...makeTrack(), version: 0 }],
    ["null", null],
  ])("Track: %s", (_name, value) => {
    expect(accepts(Track, value)).toBe(false);
  });

  it("rejects health without feature flags and a bare track event", () => {
    expect(accepts(HealthResponse, { ...HEALTH, feature_flags: {} })).toBe(false);
    expect(accepts(TrackUpdateEvent, makeTrack())).toBe(false);
  });
});

describe("direct tracks and stream events", () => {
  it("accepts a published direct track, which has no score or chords", () => {
    expect(accepts(Track, makeTrack({ cot: "off", abc_score: "", chords: [] }))).toBe(true);
  });

  it.each<[string, Schema.ConstraintDecoder<unknown>, unknown]>([
    ["deletion without an id", TrackDeletedEvent, {}],
    ["deletion with an empty id", TrackDeletedEvent, { id: "" }],
    ["deletion with a numeric id", TrackDeletedEvent, { id: 1 }],
    ["resync without a reason", ResyncEvent, {}],
    ["resync with a numeric reason", ResyncEvent, { reason: 3 }],
  ])("rejects a %s", (_name, schema, value) => {
    expect(accepts(schema, value)).toBe(false);
  });
});

describe("request schemas", () => {
  const generate = {
    mode: "create",
    style: "Pop",
    lyrics: "[Verse]",
    cot: "full",
    cfg_scale: 1,
    seed: 1,
    abc_score: null,
  };

  it.each<[string, Schema.ConstraintDecoder<unknown>, unknown]>([
    ["longest title", GenerateTrackRequest, { ...generate, title: "x".repeat(TITLE_MAX) }],
    // The server counts code points, not UTF-16 units.
    ["longest emoji title", GenerateTrackRequest, { ...generate, title: "🎹".repeat(TITLE_MAX) }],
    ["direct without a score", GenerateTrackRequest, { ...generate, cot: "off" }],
    ["direct with an empty score", GenerateTrackRequest, { ...generate, cot: "off", abc_score: "" }],
    ["melody with a score", GenerateTrackRequest, { ...generate, mode: "cover", cot: "melody", abc_score: "X:1" }],
    ["longest instruction", BranchTrackRequest, { edit_instruction: "x".repeat(EDIT_INSTRUCTION_MAX) }],
    ["longest branch title", BranchTrackRequest, { title: "x".repeat(TITLE_MAX) }],
  ])("accepts the %s", (_name, schema, value) => {
    expect(accepts(schema, value)).toBe(true);
  });

  it.each<[string, Schema.ConstraintDecoder<unknown>, unknown]>([
    ["title over the limit", GenerateTrackRequest, { ...generate, title: "x".repeat(TITLE_MAX + 1) }],
    ["blank style", GenerateTrackRequest, { ...generate, style: " " }],
    ["style over the limit", GenerateTrackRequest, { ...generate, style: "x".repeat(1001) }],
    ["blank lyrics", GenerateTrackRequest, { ...generate, lyrics: "" }],
    ["lyrics over the limit", GenerateTrackRequest, { ...generate, lyrics: "x".repeat(8001) }],
    ["CFG below the range", GenerateTrackRequest, { ...generate, cfg_scale: 0.4 }],
    ["fractional seed", GenerateTrackRequest, { ...generate, seed: 1.5 }],
    ["direct request with a score", GenerateTrackRequest, { ...generate, cot: "off", abc_score: "X:1" }],
    ["direct branch with a score", BranchTrackRequest, { cot: "off", abc_score: "X:1" }],
    ["instruction over the limit", BranchTrackRequest, { edit_instruction: "x".repeat(EDIT_INSTRUCTION_MAX + 1) }],
    ["branch title over the limit", BranchTrackRequest, { title: "x".repeat(TITLE_MAX + 1) }],
  ])("rejects a %s", (_name, schema, value) => {
    expect(accepts(schema, value)).toBe(false);
  });
});

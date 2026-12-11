import { describe, expect, it } from "vitest";
import { makeTrack } from "../test/fixtures";
import { errorLines, tokenizeAbcLine } from "./abc";
import { fileNameFor, formatTime, formatTimecode } from "./format";
import { bpmFromStyle, hasTerm, toggleTerm, withBpm } from "./style";
import { EMPTY_TRACKS, lineageOf, sortedTracks, trackReducer } from "./trackStore";

describe("style prompt", () => {
  it("keeps a single tempo", () => {
    expect(withBpm("Pop, 92 BPM", 124)).toBe("Pop, 124 BPM");
    expect(withBpm("Pop", 124)).toBe("Pop, 124 BPM");
    expect(toggleTerm("Pop, 88 BPM", "124 BPM")).toBe("Pop, 124 BPM");
    expect(bpmFromStyle("slow 76bpm lo-fi")).toBe(76);
    expect(bpmFromStyle("Pop")).toBeNull();
  });

  it("replaces a relative tempo together with its sign", () => {
    expect(toggleTerm("transpose +2, +16 BPM", "108 BPM")).toBe("transpose +2, 108 BPM");
    expect(toggleTerm("108 BPM", "+16 BPM")).toBe("+16 BPM");
    expect(toggleTerm("jazz", "+16 BPM")).toBe("jazz, +16 BPM");
    expect(toggleTerm("jazz, +16 BPM", "+16 BPM")).toBe("jazz");
    expect(withBpm("Pop, - 8 bpm", 92)).toBe("Pop, 92 BPM");
    expect(withBpm("92-108 BPM", 100)).toBe("92-100 BPM");
  });

  it("toggles terms without touching lookalikes", () => {
    expect(toggleTerm("", "Lo-Fi")).toBe("Lo-Fi");
    expect(toggleTerm("Lo-Fi, Warm Piano", "lo-fi")).toBe("Warm Piano");
    expect(hasTerm("Lo-Fi study", "Lo-Fi")).toBe(false);
  });
});

describe("track store", () => {
  const rendering = makeTrack({ status: "planning", progress: 0.2, updated_at: "2026-11-29T20:00:01.5Z" });
  const ready = makeTrack({ updated_at: "2026-11-29T20:00:03Z" });

  it("ignores an older copy that arrives late", () => {
    let state = trackReducer(EMPTY_TRACKS, { type: "upsert", track: ready, seq: 1 });
    state = trackReducer(state, { type: "upsert", track: rendering, seq: 2 });
    expect(state.tracks.get(ready.id)).toBe(ready);
    const sameInstant = { ...rendering, updated_at: ready.updated_at };
    state = trackReducer(state, { type: "upsert", track: sameInstant, seq: 3 });
    expect(state.tracks.get(ready.id)).toBe(ready);
  });

  it("keeps tracks that appeared while a snapshot was in flight, drops the rest", () => {
    let state = trackReducer(EMPTY_TRACKS, { type: "upsert", track: makeTrack({ id: "gone" }), seq: 1 });
    state = trackReducer(state, { type: "upsert", track: makeTrack({ id: "new" }), seq: 3 });
    state = trackReducer(state, { type: "snapshot", tracks: [ready], requestedAt: 2 });
    expect([...state.tracks.keys()].sort()).toEqual(["new", ready.id]);
  });

  it("never resurrects a deleted track", () => {
    let state = trackReducer(EMPTY_TRACKS, { type: "upsert", track: rendering, seq: 1 });
    state = trackReducer(state, { type: "remove", id: rendering.id });
    state = trackReducer(state, { type: "upsert", track: ready, seq: 2 });
    state = trackReducer(state, { type: "snapshot", tracks: [ready], requestedAt: 2 });
    expect(state.tracks.size).toBe(0);
  });

  it("merges known tracks only, keeping the newer copy", () => {
    const other = makeTrack({ id: "trk_2" });
    let state = trackReducer(EMPTY_TRACKS, { type: "upsert", track: rendering, seq: 1 });
    state = trackReducer(state, { type: "merge", tracks: [ready, other] });
    expect([...state.tracks.values()]).toEqual([ready]);
    state = trackReducer(state, { type: "merge", tracks: [rendering] });
    expect(state.tracks.get(ready.id)).toBe(ready);
    // Merging does not protect a track from a list that no longer has it.
    state = trackReducer(state, { type: "snapshot", tracks: [], requestedAt: 1 });
    expect(state.tracks.size).toBe(0);
  });

  it("orders newest first and lineages by version", () => {
    const v2 = makeTrack({ id: "trk_2", version: 2, created_at: "2026-11-29T21:00:00Z" });
    const state = trackReducer(EMPTY_TRACKS, { type: "snapshot", tracks: [ready, v2], requestedAt: 0 });
    const tracks = sortedTracks(state);
    expect(tracks.map((track) => track.version)).toEqual([2, 1]);
    expect(lineageOf(tracks, "trk_1").map((track) => track.version)).toEqual([1, 2]);
  });
});

describe("formatting", () => {
  it("formats times and file names", () => {
    expect(formatTime(75.9)).toBe("1:15");
    expect(formatTime(null)).toBe("–:––");
    expect(formatTimecode(7.36)).toBe("0:07.3");
    expect(formatTimecode(Number.NaN)).toBe("0:00.0");
    expect(fileNameFor("../Étude: No. 1", 2, "abc")).toBe("etude-no-1-v2.abc");
    expect(fileNameFor("夜", 1, "wav")).toBe("openmusic-v1.wav");
  });

  it("highlights ABC without losing text", () => {
    const line = '"Am"A2 c2 | e2 |] % end';
    const tokens = tokenizeAbcLine(line);
    expect(tokens.map((token) => token.text).join("")).toBe(line);
    expect(tokens.map((token) => token.kind)).toEqual(["chord", "text", "bar", "text", "bar", "text", "comment"]);
    expect([...errorLines(["Line 7: bad note", "no number"])]).toEqual([7]);
  });
});

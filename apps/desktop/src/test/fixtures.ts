import type { HealthResponse, Preset, Track, ValidateAbcResponse } from "../api/schema";

export const ABC = 'X:1\nT:Tonight Awake\nM:4/4\nL:1/8\nQ:1/4=92\nK:C\n"C"E2 G2 c2 G2 | "Am"A2 c2 e2 c2 |]';

export const makeTrack = (overrides: Partial<Track> = {}): Track => ({
  id: "trk_1",
  parent_id: null,
  root_id: "trk_1",
  version: 1,
  title: "Tonight Awake",
  mode: "create",
  status: "ready",
  stage_message: "Complete",
  progress: 1,
  style: "Warm piano pop, 92 BPM",
  lyrics: "[Verse]\nNeon fades along the lane",
  abc_score: ABC,
  chords: ["C", "Am"],
  cot: "full",
  cfg_scale: 1,
  seed: 42,
  bpm: 92,
  duration_secs: 16,
  sample_rate: 48000,
  engine: "synth-preview",
  audio_url: "/api/v1/tracks/trk_1/audio",
  waveform: [0.12, 0.45, 0.88],
  error: null,
  created_at: "2026-11-29T20:00:00Z",
  updated_at: "2026-11-29T20:00:03Z",
  ...overrides,
});

export const HEALTH: HealthResponse = {
  status: "ok",
  version: "0.1.0",
  engine: { active: "synth-preview", yue2_configured: false, yue2_reachable: false, yue2_url: null },
  feature_flags: { agentic_edit: true, cover_mode: true, ab_compare: true, yue2_remote: false },
};

export const PRESET: Preset = {
  id: "warm-piano-pop",
  name: "Warm Piano Pop",
  description: "Unhurried pop ballad",
  style: "Warm piano pop, light drums",
  lyrics: "[Verse]\nSlow light",
  cot: "full",
  bpm: 88,
  tags: ["Pop", "Piano"],
};

export const VALID: ValidateAbcResponse = {
  valid: true,
  bpm: 92,
  key: "C",
  meter: "4/4",
  note_count: 8,
  chords: ["C", "Am"],
  estimated_duration_secs: 5.2,
  errors: [],
};

export const INVALID: ValidateAbcResponse = {
  valid: false,
  bpm: null,
  key: null,
  meter: null,
  note_count: 0,
  chords: [],
  estimated_duration_secs: null,
  errors: ["line 7: unexpected character '@'"],
};

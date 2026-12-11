import type { CotMode, Track, TrackStatus } from "../api/schema";

export const STAGES = [
  { status: "planning", label: "Planning" },
  { status: "semantic", label: "Semantic" },
  { status: "synthesizing", label: "Synthesizing" },
  { status: "decoding", label: "Decoding" },
  { status: "ready", label: "Ready" },
] as const satisfies ReadonlyArray<{ status: TrackStatus; label: string }>;

/** Index into STAGES, or -1 while queued or after a failure. */
export const stageIndex = (status: TrackStatus): number => STAGES.findIndex((stage) => stage.status === status);

export const isTerminal = (track: Pick<Track, "status">): boolean =>
  track.status === "ready" || track.status === "failed";

export const COT_LABELS: Record<CotMode, string> = { full: "Full Score", melody: "Melody Only", off: "Direct" };

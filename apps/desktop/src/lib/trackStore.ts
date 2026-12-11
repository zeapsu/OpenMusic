import type { Track } from "../api/schema";
import { isTerminal } from "./stages";

export interface TrackState {
  readonly tracks: ReadonlyMap<string, Track>;
  /** Sequence number of the last event or response that touched each track. */
  readonly touched: ReadonlyMap<string, number>;
  readonly deleted: ReadonlySet<string>;
}

export type TrackAction =
  | { readonly type: "upsert"; readonly track: Track; readonly seq: number }
  | { readonly type: "merge"; readonly tracks: ReadonlyArray<Track> }
  | { readonly type: "snapshot"; readonly tracks: ReadonlyArray<Track>; readonly requestedAt: number }
  | { readonly type: "remove"; readonly id: string };

export const EMPTY_TRACKS: TrackState = { tracks: new Map(), touched: new Map(), deleted: new Set() };

/** HTTP responses and SSE events can arrive out of order; keep the newer copy. */
export const newerTrack = (current: Track | undefined, incoming: Track): Track => {
  if (current === undefined) return incoming;
  const delta = Date.parse(incoming.updated_at) - Date.parse(current.updated_at);
  if (delta !== 0 && !Number.isNaN(delta)) return delta > 0 ? incoming : current;
  if (isTerminal(current) !== isTerminal(incoming)) return isTerminal(current) ? current : incoming;
  return incoming.progress < current.progress ? current : incoming;
};

export const trackReducer = (state: TrackState, action: TrackAction): TrackState => {
  switch (action.type) {
    case "upsert": {
      const { track, seq } = action;
      if (state.deleted.has(track.id)) return state;
      const tracks = new Map(state.tracks).set(track.id, newerTrack(state.tracks.get(track.id), track));
      return { ...state, tracks, touched: new Map(state.touched).set(track.id, seq) };
    }
    case "merge": {
      // A detail response can predate a deletion this client already applied,
      // so it refreshes known tracks but never adds one.
      const tracks = new Map(state.tracks);
      for (const track of action.tracks) {
        const current = tracks.get(track.id);
        if (current !== undefined) tracks.set(track.id, newerTrack(current, track));
      }
      return { ...state, tracks };
    }
    case "snapshot": {
      const tracks = new Map<string, Track>();
      for (const track of action.tracks) {
        if (!state.deleted.has(track.id)) tracks.set(track.id, newerTrack(state.tracks.get(track.id), track));
      }
      // A track that appeared while the list request was in flight is kept.
      for (const [id, track] of state.tracks) {
        if (!tracks.has(id) && (state.touched.get(id) ?? 0) > action.requestedAt) tracks.set(id, track);
      }
      return { ...state, tracks };
    }
    case "remove": {
      const tracks = new Map(state.tracks);
      const touched = new Map(state.touched);
      tracks.delete(action.id);
      touched.delete(action.id);
      return { tracks, touched, deleted: new Set(state.deleted).add(action.id) };
    }
  }
};

export const sortedTracks = (state: TrackState): ReadonlyArray<Track> =>
  [...state.tracks.values()].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.version - a.version,
  );

export const lineageOf = (tracks: ReadonlyArray<Track>, rootId: string): ReadonlyArray<Track> =>
  tracks.filter((track) => track.root_id === rootId).sort((a, b) => a.version - b.version);

import { Result } from "effect";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { type ApiClient, type ApiError, runApi } from "../api/client";
import { type EventStreamStatus, subscribeStudioEvents } from "../api/events";
import type { HealthResponse, Preset, Track } from "../api/schema";
import { EMPTY_TRACKS, sortedTracks, trackReducer } from "../lib/trackStore";

const POLL_MS = 15_000;

const isGone = (error: ApiError): boolean => error._tag === "ApiHttpError" && error.status === 404;

export interface Studio {
  readonly health: HealthResponse | null;
  readonly presets: ReadonlyArray<Preset>;
  readonly tracks: ReadonlyArray<Track>;
  readonly tracksLoaded: boolean;
  readonly streamStatus: EventStreamStatus;
  readonly loadError: string | null;
  /** Increments each time the track list has been reconciled with the server. */
  readonly syncCount: number;
  readonly upsert: (track: Track) => void;
  /** Refreshes one track and its lineage; drops the track if it is gone. */
  readonly refreshTrack: (id: string, signal: AbortSignal) => Promise<void>;
  readonly removeTrack: (id: string) => Promise<ApiError | null>;
}

/** Server state: health, presets and the live track collection. */
export const useStudio = (api: ApiClient): Studio => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [presets, setPresets] = useState<ReadonlyArray<Preset>>([]);
  const [streamStatus, setStreamStatus] = useState<EventStreamStatus>("connecting");
  const [tracksError, setTracksError] = useState<string | null>(null);
  const [presetsError, setPresetsError] = useState<string | null>(null);
  const [syncCount, setSyncCount] = useState(0);
  const [tracksLoaded, setTracksLoaded] = useState(false);
  const [state, dispatch] = useReducer(trackReducer, EMPTY_TRACKS);
  const seq = useRef(0);
  /** Order in which track list requests were sent, and the newest one answered. */
  const listSent = useRef(0);
  const listAnswered = useRef(0);
  const tracksStale = useRef(true);
  const presetsStale = useRef(true);

  const upsert = useCallback((track: Track) => {
    seq.current += 1;
    dispatch({ type: "upsert", track, seq: seq.current });
  }, []);

  const refreshHealth = useCallback(
    async (signal: AbortSignal) => {
      const result = await runApi(api.getHealth(), signal);
      if (result !== null) setHealth(Result.isSuccess(result) ? result.success : null);
    },
    [api],
  );

  const refreshPresets = useCallback(
    async (signal: AbortSignal) => {
      const result = await runApi(api.getPresets(), signal);
      if (result === null) return;
      if (Result.isSuccess(result)) setPresets(result.success.presets);
      presetsStale.current = Result.isFailure(result);
      setPresetsError(Result.isFailure(result) ? result.failure.message : null);
    },
    [api],
  );

  /** Makes the track collection match the server, including missed deletions. */
  const reconcile = useCallback(
    async (signal: AbortSignal) => {
      const requestedAt = seq.current;
      listSent.current += 1;
      const order = listSent.current;
      const result = await runApi(api.listTracks(), signal);
      // An older list must not undo a newer one that was answered first.
      if (result === null || order < listAnswered.current) return;
      listAnswered.current = order;
      tracksStale.current = Result.isFailure(result);
      setTracksError(Result.isFailure(result) ? result.failure.message : null);
      if (Result.isFailure(result)) return;
      dispatch({ type: "snapshot", tracks: result.success.tracks, requestedAt });
      setTracksLoaded(true);
      setSyncCount((count) => count + 1);
    },
    [api],
  );

  const refreshTrack = useCallback(
    async (id: string, signal: AbortSignal) => {
      const result = await runApi(api.getTrackDetail(id), signal);
      if (result === null || signal.aborted) return;
      if (Result.isSuccess(result)) dispatch({ type: "merge", tracks: [result.success.track, ...result.success.lineage] });
      else if (isGone(result.failure)) dispatch({ type: "remove", id });
    },
    [api],
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const refreshAll = () => {
      void reconcile(signal);
      void refreshPresets(signal);
      void refreshHealth(signal);
    };
    refreshAll();
    const subscription = subscribeStudioEvents(api.baseUrl, {
      onTrackUpdate: upsert,
      onTrackDeleted: (id) => dispatch({ type: "remove", id }),
      onResync: () => void reconcile(signal),
      onStatusChange: (status) => {
        if (signal.aborted) return;
        setStreamStatus(status);
        // Anything that changed while the stream was down is only in the list.
        if (status === "open") refreshAll();
      },
    });
    const poll = setInterval(() => {
      void refreshHealth(signal);
      if (tracksStale.current) void reconcile(signal);
      if (presetsStale.current) void refreshPresets(signal);
    }, POLL_MS);
    return () => {
      controller.abort();
      subscription.close();
      clearInterval(poll);
    };
  }, [api, reconcile, refreshHealth, refreshPresets, upsert]);

  const removeTrack = useCallback(
    async (id: string) => {
      const result = await runApi(api.deleteTrack(id));
      if (result !== null && Result.isFailure(result) && !isGone(result.failure)) return result.failure;
      dispatch({ type: "remove", id });
      return null;
    },
    [api],
  );

  const tracks = useMemo(() => sortedTracks(state), [state]);
  return {
    health,
    presets,
    tracks,
    tracksLoaded,
    streamStatus,
    loadError: tracksError ?? presetsError,
    syncCount,
    upsert,
    refreshTrack,
    removeTrack,
  };
};

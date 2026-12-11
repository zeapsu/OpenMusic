import { act, renderHook, waitFor } from "@testing-library/react";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ApiClient, ApiHttpError, ApiNetworkError, makeApiClient } from "../api/client";
import type { Track } from "../api/schema";
import { FakeEventSource } from "../test/eventSource";
import { HEALTH, makeTrack, PRESET } from "../test/fixtures";
import { useStudio } from "./useStudio";

const v1 = makeTrack();
const v2 = makeTrack({ id: "trk_2", parent_id: "trk_1", version: 2, created_at: "2026-11-29T20:01:00Z" });

const setup = (serverTracks: ReadonlyArray<Track> = [v2, v1]) => {
  const server = { tracks: serverTracks };
  const listTracks = vi.fn<ApiClient["listTracks"]>(() => Effect.sync(() => ({ tracks: server.tracks })));
  const getTrackDetail = vi.fn<ApiClient["getTrackDetail"]>(() => Effect.succeed({ track: v1, lineage: [v1, v2] }));
  const api: ApiClient = {
    ...makeApiClient(""),
    getHealth: () => Effect.succeed(HEALTH),
    getPresets: () => Effect.succeed({ presets: [PRESET] }),
    listTracks,
    getTrackDetail,
    deleteTrack: () => Effect.void,
  };
  const { result, unmount } = renderHook(() => useStudio(api));
  const ids = () => result.current.tracks.map((track) => track.id);
  return { server, listTracks, getTrackDetail, result, ids, unmount };
};

const loaded = async (studio: ReturnType<typeof setup>) => {
  await waitFor(() => expect(studio.result.current.tracksLoaded).toBe(true));
  return studio;
};

/** A list response the test releases by hand. */
const deferredList = () => {
  let release: (tracks: ReadonlyArray<Track>) => void = () => {};
  const response = new Promise<{ tracks: ReadonlyArray<Track> }>((resolve) => {
    release = (tracks) => resolve({ tracks });
  });
  return { effect: Effect.promise(() => response), release };
};

const source = () => FakeEventSource.latest();

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useStudio", () => {
  it("removes a track on track_deleted and ignores later copies of it", async () => {
    const { result, ids } = await loaded(setup());
    expect(ids()).toEqual(["trk_2", "trk_1"]);
    act(() => source().send("track_deleted", { id: "trk_2" }));
    expect(ids()).toEqual(["trk_1"]);

    act(() => source().send("track_update", { track: { ...v2, updated_at: "2026-11-29T20:09:00Z" } }));
    await act(() => result.current.refreshTrack("trk_1", new AbortController().signal));
    expect(ids()).toEqual(["trk_1"]);
  });

  it("reconciles on resync, dropping deleted tracks and picking up missed ones", async () => {
    const { server, listTracks, result, ids } = await loaded(setup());
    const before = listTracks.mock.calls.length;
    const syncs = result.current.syncCount;
    const missed = makeTrack({ id: "trk_3", root_id: "trk_3", created_at: "2026-11-29T20:05:00Z" });
    server.tracks = [missed, v1];
    act(() => source().send("resync", { reason: "lagged" }));
    await waitFor(() => expect(ids()).toEqual(["trk_3", "trk_1"]));
    expect(listTracks).toHaveBeenCalledTimes(before + 1);
    expect(result.current.syncCount).toBe(syncs + 1);
  });

  it("reconciles when the stream reconnects after a disconnect", async () => {
    const { server, listTracks, result, ids } = await loaded(setup());
    act(() => source().open());
    await waitFor(() => expect(result.current.streamStatus).toBe("open"));
    const before = listTracks.mock.calls.length;

    server.tracks = [v1];
    act(() => source().fail());
    expect(result.current.streamStatus).toBe("reconnecting");
    expect(ids()).toEqual(["trk_2", "trk_1"]);
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2), { timeout: 2000 });
    act(() => source().open());
    await waitFor(() => expect(ids()).toEqual(["trk_1"]));
    expect(listTracks).toHaveBeenCalledTimes(before + 1);
  });

  it("ignores an older list that is answered after a newer one", async () => {
    const { listTracks, ids } = await loaded(setup());
    const older = deferredList();
    const newer = deferredList();
    listTracks.mockReturnValueOnce(older.effect).mockReturnValueOnce(newer.effect);
    act(() => {
      source().send("resync", { reason: "lagged" });
      source().send("resync", { reason: "lagged" });
    });
    await act(async () => newer.release([v1]));
    await waitFor(() => expect(ids()).toEqual(["trk_1"]));
    await act(async () => older.release([v2, v1]));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(ids()).toEqual(["trk_1"]);
  });

  it("keeps a track announced while the list request was in flight", async () => {
    const { listTracks, ids } = await loaded(setup());
    const list = deferredList();
    listTracks.mockReturnValueOnce(list.effect);
    act(() => source().send("resync", { reason: "lagged" }));
    act(() => source().send("track_update", { track: makeTrack({ id: "trk_9", created_at: "2026-11-29T21:00:00Z" }) }));
    await act(async () => list.release([v1]));
    await waitFor(() => expect(ids()).toEqual(["trk_9", "trk_1"]));
  });

  it("retries a failed reconciliation on the next poll", async () => {
    vi.useFakeTimers();
    const { server, listTracks, result, ids } = setup();
    await act(() => vi.advanceTimersByTimeAsync(0));
    server.tracks = [v1];
    listTracks.mockReturnValueOnce(Effect.fail(new ApiNetworkError({ message: "Not reachable.", cause: null })));
    act(() => source().send("resync", { reason: "lagged" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.loadError).toBe("Not reachable.");
    expect(ids()).toEqual(["trk_2", "trk_1"]);
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(result.current.loadError).toBeNull();
    expect(ids()).toEqual(["trk_1"]);
  });

  it("drops a track whose detail is gone and updates known lineage only", async () => {
    const { getTrackDetail, result, ids } = await loaded(setup([v1]));
    getTrackDetail.mockReturnValueOnce(Effect.succeed({ track: { ...v1, title: "Renamed" }, lineage: [v1, v2] }));
    await act(() => result.current.refreshTrack("trk_1", new AbortController().signal));
    expect(ids()).toEqual(["trk_1"]);

    getTrackDetail.mockReturnValueOnce(Effect.fail(new ApiHttpError({ status: 404, message: "Track not found" })));
    await act(() => result.current.refreshTrack("trk_1", new AbortController().signal));
    expect(ids()).toEqual([]);
  });

  it("closes the stream and stops reconciling on unmount", async () => {
    const { listTracks, unmount } = await loaded(setup());
    const stream = source();
    unmount();
    const before = listTracks.mock.calls.length;
    stream.send("resync", { reason: "lagged" });
    stream.open();
    expect(stream.closed).toBe(true);
    expect(listTracks).toHaveBeenCalledTimes(before);
  });
});

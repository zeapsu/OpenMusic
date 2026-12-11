import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource } from "../test/eventSource";
import { makeTrack } from "../test/fixtures";
import { reconnectDelayMs, subscribeStudioEvents } from "./events";

const latest = () => FakeEventSource.latest();

beforeEach(() => {
  FakeEventSource.reset();
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const subscribe = () => {
  const handlers = { onTrackUpdate: vi.fn(), onTrackDeleted: vi.fn(), onResync: vi.fn(), onStatusChange: vi.fn() };
  return { ...handlers, subscription: subscribeStudioEvents("http://127.0.0.1:8787", handlers) };
};

describe("subscribeStudioEvents", () => {
  it("delivers decoded tracks and skips malformed events", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { onTrackUpdate } = subscribe();
    expect(latest().url).toBe("http://127.0.0.1:8787/api/v1/events");
    const track = makeTrack();
    latest().send("track_update", { track });
    latest().send("track_update", { track: { ...track, status: "done" } });
    latest().send("track_update", "{");
    expect(onTrackUpdate).toHaveBeenCalledExactlyOnceWith(track);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("delivers deletions and resync requests, skipping malformed ones", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { onTrackDeleted, onResync } = subscribe();
    latest().send("track_deleted", { id: "trk_1" });
    latest().send("track_deleted", { id: "" });
    latest().send("track_deleted", { track: makeTrack() });
    expect(onTrackDeleted).toHaveBeenCalledExactlyOnceWith("trk_1");
    latest().send("resync", { reason: "lagged" });
    latest().send("resync", {});
    expect(onResync).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("reconnects with a growing delay and resets it once open", () => {
    const { onStatusChange } = subscribe();
    latest().fail();
    expect(latest().closed).toBe(true);
    expect(onStatusChange).toHaveBeenLastCalledWith("reconnecting");
    vi.advanceTimersByTime(499);
    expect(FakeEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.instances).toHaveLength(2);
    latest().fail();
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    latest().open();
    expect(onStatusChange).toHaveBeenLastCalledWith("open");
    latest().fail();
    vi.advanceTimersByTime(500);
    expect(FakeEventSource.instances).toHaveLength(4);
  });

  it("caps the delay", () => {
    expect([0, 1, 2, 3, 4, 5, 50].map(reconnectDelayMs)).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000]);
  });

  it("closes the source, cancels reconnects and ignores late events", () => {
    const { onTrackUpdate, onTrackDeleted, onResync, onStatusChange, subscription } = subscribe();
    const first = latest();
    first.fail();
    subscription.close();
    subscription.close();
    vi.advanceTimersByTime(60_000);
    first.send("track_update", { track: makeTrack() });
    first.send("track_deleted", { id: "trk_1" });
    first.send("resync", { reason: "lagged" });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(onTrackUpdate).not.toHaveBeenCalled();
    expect(onTrackDeleted).not.toHaveBeenCalled();
    expect(onResync).not.toHaveBeenCalled();
    expect(onStatusChange.mock.calls.filter(([status]) => status === "closed")).toHaveLength(1);
  });
});

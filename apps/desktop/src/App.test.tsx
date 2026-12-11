import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { type ApiClient, makeApiClient } from "./api/client";
import { FakeEventSource } from "./test/eventSource";
import { HEALTH, makeTrack, PRESET, VALID } from "./test/fixtures";

const v1 = makeTrack();
const v2 = makeTrack({ id: "trk_2", parent_id: "trk_1", version: 2, title: "Night Branch" });

const api: ApiClient = {
  ...makeApiClient(""),
  getHealth: () => Effect.succeed(HEALTH),
  getPresets: () => Effect.succeed({ presets: [PRESET] }),
  listTracks: () => Effect.succeed({ tracks: [v2, v1] }),
  getTrackDetail: (id) => Effect.succeed({ track: id === v1.id ? v1 : v2, lineage: [v1, v2] }),
  validateAbc: () => Effect.succeed(VALID),
  deleteTrack: () => Effect.void,
};

beforeEach(() => {
  FakeEventSource.reset();
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => vi.unstubAllGlobals());

describe("App", () => {
  it("cues the selected track, compares versions, deletes, and cleans up", async () => {
    const user = userEvent.setup();
    const view = render(<App api={api} />);
    expect(await screen.findByTestId("engine-status")).toHaveTextContent("Synth Preview");
    const player = within(screen.getByTestId("player-bar"));
    expect(player.getByRole("button", { name: "Play" })).toBeDisabled();

    const library = within(screen.getByRole("region", { name: "Track library" }));
    await user.click(await library.findByRole("button", { name: "Night Branch" }));
    expect(player.getByText("Night Branch")).toBeInTheDocument();
    expect(player.getByTestId("player-duration")).toHaveTextContent("0:16.0");

    await user.click(player.getByRole("radio", { name: "B v1" }));
    expect(player.getByText("Tonight Awake")).toBeInTheDocument();

    await user.click(library.getByRole("button", { name: "Delete Night Branch" }));
    await user.click(library.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(library.queryByRole("button", { name: "Night Branch" })).not.toBeInTheDocument());
    expect(player.getByText("Nothing loaded")).toBeInTheDocument();

    view.unmount();
    expect(FakeEventSource.instances.every((source) => source.closed)).toBe(true);
  });

  const openNightBranch = async (client: ApiClient) => {
    const user = userEvent.setup();
    render(<App api={client} />);
    const library = within(screen.getByRole("region", { name: "Track library" }));
    await user.click(await library.findByRole("button", { name: "Night Branch" }));
    return {
      library,
      player: within(screen.getByTestId("player-bar")),
      studio: within(screen.getByRole("region", { name: "Score Studio" })),
    };
  };

  it("clears the library, selection, lineage and player when another client deletes the track", async () => {
    const { library, player, studio } = await openNightBranch(api);
    expect(studio.getByTestId("lineage-v2")).toBeInTheDocument();
    expect(player.getByText("Night Branch")).toBeInTheDocument();

    act(() => FakeEventSource.latest().send("track_deleted", { id: "trk_2" }));
    expect(library.queryByRole("button", { name: "Night Branch" })).not.toBeInTheDocument();
    expect(library.getByRole("button", { name: "Tonight Awake" })).toBeInTheDocument();
    expect(studio.getByText(/Select a track to edit/)).toBeInTheDocument();
    expect(player.getByText("Nothing loaded")).toBeInTheDocument();
  });

  it("drops only the deleted version from the lineage and the A/B deck", async () => {
    const { player, studio } = await openNightBranch(api);
    await userEvent.click(studio.getByRole("button", { name: "Compare with v1" }));
    act(() => FakeEventSource.latest().send("track_deleted", { id: "trk_1" }));
    expect(studio.queryByTestId("lineage-v1")).not.toBeInTheDocument();
    expect(studio.getByTestId("lineage-v2")).toBeInTheDocument();
    expect(player.getByText("Night Branch")).toBeInTheDocument();
  });

  it("reloads the selected track's detail after a resync and deselects it when it is gone", async () => {
    let tracks = [v2, v1];
    const getTrackDetail = vi.fn(api.getTrackDetail);
    const listTracks = vi.fn<ApiClient["listTracks"]>(() => Effect.sync(() => ({ tracks })));
    const { player, studio } = await openNightBranch({
      ...api,
      getTrackDetail,
      listTracks,
    });
    const before = getTrackDetail.mock.calls.length;
    act(() => FakeEventSource.latest().send("resync", { reason: "lagged" }));
    await waitFor(() => expect(getTrackDetail.mock.calls.length).toBeGreaterThan(before));
    expect(getTrackDetail).toHaveBeenLastCalledWith("trk_2");

    tracks = [v1];
    act(() => FakeEventSource.latest().send("resync", { reason: "lagged" }));
    expect(await studio.findByText(/Select a track to edit/)).toBeInTheDocument();
    expect(player.getByText("Nothing loaded")).toBeInTheDocument();

    // The deleted track is no longer asked for.
    const details = getTrackDetail.mock.calls.length;
    const lists = listTracks.mock.calls.length;
    act(() => FakeEventSource.latest().send("resync", { reason: "lagged" }));
    await waitFor(() => expect(listTracks.mock.calls.length).toBeGreaterThan(lists));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(getTrackDetail).toHaveBeenCalledTimes(details);
  });

  it("offers no ABC download for a direct track", async () => {
    const direct = { ...v2, cot: "off" as const, abc_score: "", chords: [] };
    const { player } = await openNightBranch({
      ...api,
      listTracks: () => Effect.succeed({ tracks: [direct, v1] }),
      getTrackDetail: () => Effect.succeed({ track: direct, lineage: [v1, direct] }),
    });
    expect(player.getByRole("button", { name: "Download ABC score" })).toBeDisabled();
    expect(player.getByRole("button", { name: "Download audio" })).toBeEnabled();
  });
});

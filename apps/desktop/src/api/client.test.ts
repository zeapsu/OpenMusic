import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HEALTH, makeTrack } from "../test/fixtures";
import { type ApiError, makeApiClient, runApi } from "./client";

const api = makeApiClient("http://127.0.0.1:8787/");

const stubFetch = (respond: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const mock = vi.fn((url: string, init: RequestInit) => Promise.resolve(respond(url, init)));
  vi.stubGlobal("fetch", mock);
  return mock;
};

const failureOf = <A>(effect: Effect.Effect<A, ApiError>) => Effect.runPromise(Effect.flip(effect));

afterEach(() => vi.unstubAllGlobals());

describe("makeApiClient", () => {
  it("decodes a successful response", async () => {
    stubFetch(() => Response.json(HEALTH));
    expect(await Effect.runPromise(api.getHealth())).toEqual(HEALTH);
  });

  it("posts the branch body to an encoded track URL", async () => {
    const fetchMock = stubFetch(() => Response.json({ track: makeTrack({ version: 2 }) }, { status: 202 }));
    const { track } = await Effect.runPromise(api.branchTrack("a/b", { edit_instruction: "transpose +2" }));
    expect(track.version).toBe(2);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:8787/api/v1/tracks/a%2Fb/branch");
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe('{"edit_instruction":"transpose +2"}');
  });

  it.each<[string, Effect.Effect<unknown, ApiError>, string]>([
    ["long title", api.branchTrack("trk_1", { title: "x".repeat(201) }), "Title must be at most 200 characters."],
    [
      "long instruction",
      api.branchTrack("trk_1", { edit_instruction: "x".repeat(1001) }),
      "Edit instruction must be at most 1000 characters.",
    ],
    [
      "direct request with a score",
      api.generateTrack({
        mode: "create",
        style: "Pop",
        lyrics: "[Verse]",
        cot: "off",
        cfg_scale: 1,
        seed: 1,
        abc_score: "X:1",
      }),
      "Direct generation cannot be combined with an ABC score.",
    ],
  ])("refuses to send a %s", async (_name, request, message) => {
    const fetchMock = stubFetch(() => Response.json({ track: makeTrack() }, { status: 202 }));
    expect(await failureOf(request)).toMatchObject({ _tag: "ApiRequestError", message });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts an empty 204 on delete", async () => {
    stubFetch(() => new Response(null, { status: 204 }));
    expect(await Effect.runPromise(api.deleteTrack("trk_1"))).toBeUndefined();
  });

  it("maps an error status to ApiHttpError with the server message", async () => {
    stubFetch(() => Response.json({ error: "Line 2: bad meter" }, { status: 400 }));
    expect(await failureOf(api.listTracks())).toMatchObject({
      _tag: "ApiHttpError",
      status: 400,
      message: "Line 2: bad meter",
    });
  });

  it("maps a rejected fetch to ApiNetworkError", async () => {
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await failureOf(api.getPresets())).toMatchObject({ _tag: "ApiNetworkError" });
  });

  it.each(["not json", '{"tracks":[{"id":1}]}'])("maps %j to ApiDecodeError", async (body) => {
    stubFetch(() => new Response(body));
    expect(await failureOf(api.listTracks())).toMatchObject({ _tag: "ApiDecodeError" });
  });

  it("builds media URLs", () => {
    expect(api.getAudioUrl("trk_1")).toBe("http://127.0.0.1:8787/api/v1/tracks/trk_1/audio");
    expect(api.getScoreUrl("trk_1")).toBe("http://127.0.0.1:8787/api/v1/tracks/trk_1/score.abc");
    expect(makeApiClient("").getAudioUrl("trk_1")).toBe("/api/v1/tracks/trk_1/audio");
  });
});

describe("runApi", () => {
  it("aborts the request and resolves to null when interrupted", async () => {
    let requestSignal: AbortSignal | null | undefined;
    stubFetch((_url, init) => {
      requestSignal = init.signal;
      return new Promise<Response>(() => {});
    });
    const controller = new AbortController();
    const pending = runApi(api.getHealth(), controller.signal);
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort();
    expect(await pending).toBeNull();
    expect(requestSignal?.aborted).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { AudioPlayer } from "./player";

let elements: HTMLAudioElement[] = [];

beforeEach(() => {
  elements = [];
  const RealAudio = window.Audio;
  vi.stubGlobal(
    "Audio",
    class {
      constructor() {
        const audio = new RealAudio();
        Object.defineProperty(audio, "duration", { value: 20, configurable: true });
        elements.push(audio);
        return audio;
      }
    },
  );
  return () => vi.unstubAllGlobals();
});

const deck = (index: number): HTMLAudioElement => {
  const element = elements[index];
  if (element === undefined) throw new Error("Deck missing");
  return element;
};

describe("AudioPlayer", () => {
  it("switches between A and B at the same timestamp and keeps playing", () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play");
    const player = new AudioPlayer();
    player.load("v1", "/v1", true);
    player.setCompare("v2", "/v2");
    player.seek(7.5);
    player.switchTo("b");
    expect(deck(1).currentTime).toBe(7.5);
    expect(play.mock.contexts.at(-1)).toBe(deck(1));
    expect(player.getSnapshot()).toMatchObject({ active: "b", playing: true, currentTime: 7.5 });
    player.seek(9);
    player.switchTo("a");
    expect(deck(0).currentTime).toBe(9);
  });

  it("ignores media events from the silent deck", () => {
    const player = new AudioPlayer();
    player.load("v1", "/v1", true);
    player.setCompare("v2", "/v2");
    deck(1).dispatchEvent(new Event("error"));
    expect(player.getSnapshot()).toMatchObject({ playing: true, error: null });
    deck(0).dispatchEvent(new Event("error"));
    expect(player.getSnapshot()).toMatchObject({ playing: false, error: "Playback failed." });
  });

  it("ignores a play rejection from a superseded load", async () => {
    let reject: (cause: unknown) => void = () => {};
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementationOnce(
      () => new Promise((_resolve, fail) => (reject = fail)),
    );
    const player = new AudioPlayer();
    player.load("v1", "/v1", true);
    player.load("v2", "/v2", true);
    reject(new Error("late"));
    await Promise.resolve();
    expect(player.getSnapshot()).toMatchObject({ a: "v2", playing: true, error: null });
  });

  it("releases media on dispose and works again after attach", () => {
    const player = new AudioPlayer();
    player.load("v1", "/v1", false);
    player.dispose();
    expect(deck(0).hasAttribute("src")).toBe(false);
    deck(0).dispatchEvent(new Event("ended"));
    player.attach();
    player.load("v2", "/v2", true);
    deck(0).dispatchEvent(new Event("ended"));
    expect(player.getSnapshot()).toMatchObject({ a: "v2", playing: false });
  });

  it("drops a deleted track from its deck", () => {
    const player = new AudioPlayer();
    player.load("v1", "/v1", true);
    player.setCompare("v2", "/v2");
    player.switchTo("b");
    player.forget("v2");
    expect(player.getSnapshot()).toMatchObject({ active: "a", a: "v1", b: null });
    player.forget("v1");
    expect(player.getSnapshot()).toMatchObject({ a: null, playing: false });
  });
});

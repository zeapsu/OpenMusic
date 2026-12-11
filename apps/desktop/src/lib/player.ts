export type Slot = "a" | "b";

export interface PlayerState {
  readonly a: string | null;
  readonly b: string | null;
  readonly active: Slot;
  readonly playing: boolean;
  readonly loading: boolean;
  readonly currentTime: number;
  /** 0 until metadata is known. */
  readonly duration: number;
  readonly volume: number;
  readonly error: string | null;
}

interface Deck {
  readonly audio: HTMLAudioElement;
  trackId: string | null;
}

const MEDIA_ERRORS: Record<number, string> = {
  2: "The audio stream was interrupted.",
  3: "The audio file could not be decoded.",
  4: "The audio for this version is not available.",
};

/**
 * Two preloaded decks, so an A/B switch is a seek and a swap rather than a
 * reload. Exposes the subscribe/getSnapshot pair for useSyncExternalStore.
 */
export class AudioPlayer {
  #state: PlayerState = {
    a: null,
    b: null,
    active: "a",
    playing: false,
    loading: false,
    currentTime: 0,
    duration: 0,
    volume: 0.9,
    error: null,
  };
  readonly #listeners = new Set<() => void>();
  readonly #decks: Record<Slot, Deck>;
  #abort = new AbortController();

  constructor() {
    this.#decks = { a: this.#makeDeck("a"), b: this.#makeDeck("b") };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): PlayerState => this.#state;

  /** Reads the element directly, for frame-accurate drawing. */
  readonly now = (): number => this.#deck().audio.currentTime;

  load(trackId: string, url: string, autoplay: boolean): void {
    this.#unload("b");
    const deck = this.#decks.a;
    deck.trackId = trackId;
    deck.audio.src = url;
    deck.audio.load();
    this.#set({
      a: trackId,
      b: null,
      active: "a",
      playing: false,
      loading: true,
      currentTime: 0,
      duration: 0,
      error: null,
    });
    if (autoplay) this.play();
  }

  play(): void {
    const deck = this.#deck();
    if (deck.trackId === null) return;
    this.#set({ playing: true, error: null });
    this.#start(deck);
  }

  pause(): void {
    this.#deck().audio.pause();
    this.#set({ playing: false });
  }

  toggle(): void {
    if (this.#state.playing) this.pause();
    else this.play();
  }

  seek(seconds: number): void {
    const { audio } = this.#deck();
    const limit = Number.isFinite(audio.duration) ? audio.duration : 0;
    audio.currentTime = Math.min(Math.max(0, seconds), limit);
    this.#set({ currentTime: audio.currentTime });
  }

  setVolume(volume: number): void {
    const value = Math.min(1, Math.max(0, volume));
    this.#decks.a.audio.volume = value;
    this.#decks.b.audio.volume = value;
    this.#set({ volume: value });
  }

  /** Preloads the comparison version on deck B without changing what plays. */
  setCompare(trackId: string, url: string): void {
    if (this.#state.b === trackId) return;
    if (this.#state.active === "b") this.switchTo("a");
    const deck = this.#decks.b;
    deck.trackId = trackId;
    deck.audio.src = url;
    deck.audio.load();
    this.#set({ b: trackId });
  }

  clearCompare(): void {
    if (this.#state.active === "b") this.switchTo("a");
    this.#unload("b");
    this.#set({ b: null });
  }

  /** Moves playback to the other deck at the same timestamp. */
  switchTo(slot: Slot): void {
    if (slot === this.#state.active || this.#decks[slot].trackId === null) return;
    const from = this.#deck();
    const to = this.#decks[slot];
    const time = from.audio.currentTime;
    from.audio.pause();
    const end = Number.isFinite(to.audio.duration) ? Math.max(0, to.audio.duration - 0.05) : time;
    to.audio.currentTime = Math.min(time, end);
    this.#set({
      active: slot,
      currentTime: to.audio.currentTime,
      duration: Number.isFinite(to.audio.duration) ? to.audio.duration : 0,
      loading: to.audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA,
      error: to.audio.error === null ? null : (MEDIA_ERRORS[to.audio.error.code] ?? "Playback failed."),
    });
    if (this.#state.playing) this.#start(to);
  }

  /** Drops a track that no longer exists from whichever deck holds it. */
  forget(trackId: string): void {
    if (this.#state.b === trackId) this.clearCompare();
    if (this.#state.a === trackId) this.stop();
  }

  stop(): void {
    this.#unload("a");
    this.#unload("b");
    this.#set({
      a: null,
      b: null,
      active: "a",
      playing: false,
      loading: false,
      currentTime: 0,
      duration: 0,
      error: null,
    });
  }

  /** Releases media and listeners. `attach` makes the instance usable again. */
  dispose(): void {
    this.stop();
    this.#abort.abort();
  }

  /** Re-binds element listeners after `dispose` (React StrictMode remounts). */
  attach(): void {
    if (!this.#abort.signal.aborted) return;
    this.#abort = new AbortController();
    this.#listen("a", this.#decks.a);
    this.#listen("b", this.#decks.b);
  }

  #deck(): Deck {
    return this.#decks[this.#state.active];
  }

  #set(patch: Partial<PlayerState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }

  #makeDeck(slot: Slot): Deck {
    const audio = new Audio();
    audio.preload = "auto";
    audio.volume = this.#state.volume;
    const deck: Deck = { audio, trackId: null };
    this.#listen(slot, deck);
    return deck;
  }

  #listen(slot: Slot, deck: Deck): void {
    const { audio } = deck;
    const on = (type: string, handler: () => void) =>
      audio.addEventListener(
        type,
        () => {
          if (deck.trackId !== null && this.#state.active === slot) handler();
        },
        { signal: this.#abort.signal },
      );
    const syncDuration = () => this.#set({ duration: Number.isFinite(audio.duration) ? audio.duration : 0 });
    on("loadedmetadata", syncDuration);
    on("durationchange", syncDuration);
    on("canplay", () => this.#set({ loading: false }));
    on("playing", () => this.#set({ loading: false }));
    on("waiting", () => this.#set({ loading: true }));
    on("timeupdate", () => this.#set({ currentTime: audio.currentTime }));
    on("seeked", () => this.#set({ currentTime: audio.currentTime }));
    // The OS can pause media (media keys). A late event from an A/B swap that
    // has since resumed this deck finds it no longer paused.
    on("pause", () => {
      if (audio.paused && !audio.ended) this.#set({ playing: false });
    });
    on("ended", () => this.#set({ playing: false, currentTime: audio.currentTime }));
    on("error", () =>
      this.#set({
        playing: false,
        loading: false,
        error: MEDIA_ERRORS[audio.error?.code ?? 0] ?? "Playback failed.",
      }),
    );
  }

  #start(deck: Deck): void {
    const trackId = deck.trackId;
    deck.audio.play().catch((cause: unknown) => {
      // AbortError: a newer load or pause superseded this request.
      const stale = deck.trackId !== trackId || this.#deck() !== deck;
      if (stale || (cause instanceof DOMException && cause.name === "AbortError")) return;
      this.#set({
        playing: false,
        loading: false,
        error:
          this.#state.error ??
          (cause instanceof DOMException && cause.name === "NotAllowedError"
            ? "Press play again to allow audio."
            : "Playback failed."),
      });
    });
  }

  #unload(slot: Slot): void {
    const deck = this.#decks[slot];
    deck.trackId = null;
    deck.audio.pause();
    deck.audio.removeAttribute("src");
    deck.audio.load();
  }
}

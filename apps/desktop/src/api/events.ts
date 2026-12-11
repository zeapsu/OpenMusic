import { Exit, Schema } from "effect";
import { ResyncEvent, type Track, TrackDeletedEvent, TrackUpdateEvent } from "./schema";

export type EventStreamStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface StudioEventHandlers {
  readonly onTrackUpdate: (track: Track) => void;
  readonly onTrackDeleted: (id: string) => void;
  /** The server dropped events for this subscriber. */
  readonly onResync: () => void;
  readonly onStatusChange: (status: EventStreamStatus) => void;
}

export interface StudioEventSubscription {
  readonly close: () => void;
}

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 15_000;

/** Exponential backoff: 0.5s, 1s, 2s, … capped at 15s. */
export const reconnectDelayMs = (attempt: number): number =>
  Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 10));

export const subscribeStudioEvents = (
  apiBaseUrl: string,
  { onTrackUpdate, onTrackDeleted, onResync, onStatusChange }: StudioEventHandlers,
): StudioEventSubscription => {
  const url = `${apiBaseUrl.replace(/\/+$/, "")}/api/v1/events`;
  let source: EventSource | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let closed = false;

  const connect = () => {
    timer = null;
    const current = new EventSource(url);
    source = current;
    const isStale = () => closed || source !== current;

    const listen = <S extends Schema.ConstraintDecoder<unknown>>(
      name: string,
      schema: S,
      handle: (event: S["Type"]) => void,
    ) => {
      const decode = Schema.decodeUnknownExit(Schema.fromJsonString(schema));
      current.addEventListener(name, (event: MessageEvent<unknown>) => {
        if (isStale()) return;
        const decoded = decode(event.data);
        if (Exit.isSuccess(decoded)) handle(decoded.value);
        else console.warn(`Ignored malformed ${name} event`, decoded.cause);
      });
    };

    current.addEventListener("open", () => {
      if (isStale()) return;
      attempt = 0;
      onStatusChange("open");
    });
    listen("track_update", TrackUpdateEvent, ({ track }) => onTrackUpdate(track));
    listen("track_deleted", TrackDeletedEvent, ({ id }) => onTrackDeleted(id));
    listen("resync", ResyncEvent, () => onResync());
    current.addEventListener("error", () => {
      if (isStale()) return;
      // Native retry gives up on HTTP errors, so reconnecting is handled here.
      current.close();
      source = null;
      onStatusChange("reconnecting");
      timer = setTimeout(connect, reconnectDelayMs(attempt));
      attempt += 1;
    });
  };

  onStatusChange("connecting");
  connect();

  return {
    close: () => {
      if (closed) return;
      closed = true;
      if (timer !== null) clearTimeout(timer);
      source?.close();
      source = null;
      onStatusChange("closed");
    },
  };
};

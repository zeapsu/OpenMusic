import { AudioLines, Flag, Radio, RadioTower } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { EventStreamStatus } from "../api/events";
import type { FeatureFlags, HealthResponse } from "../api/schema";

interface Props {
  readonly health: HealthResponse | null;
  readonly streamStatus: EventStreamStatus;
}

const FLAG_LABELS: Record<keyof FeatureFlags, string> = {
  agentic_edit: "Agentic edit",
  cover_mode: "Cover mode",
  ab_compare: "A/B compare",
  yue2_remote: "YuE2 remote worker",
};
const FLAG_KEYS = Object.keys(FLAG_LABELS) as ReadonlyArray<keyof FeatureFlags>;

const STREAM_LABELS: Record<EventStreamStatus, string> = {
  connecting: "Connecting",
  open: "Live",
  reconnecting: "Reconnecting",
  closed: "Closed",
};

const engineSummary = (health: HealthResponse | null): { label: string; detail: string; tone: string } => {
  if (health === null) {
    return { label: "Server offline", detail: "No answer from the OpenMusic server", tone: "bg-bad" };
  }
  const { engine } = health;
  if (engine.active === "synth-preview") {
    return {
      label: "Synth Preview",
      detail: "Instrumental ABC preview (connect YuE2-3B MLX/CUDA worker for sung vocals)",
      tone: "bg-ember",
    };
  }
  return engine.yue2_reachable
    ? { label: "YuE2-3B Live", detail: engine.yue2_url ?? "YuE2 worker", tone: "bg-ok" }
    : { label: "YuE2-3B unreachable", detail: engine.yue2_url ?? "YuE2 worker", tone: "bg-bad" };
};

const FlagsPopover = ({ flags }: { readonly flags: FeatureFlags | null }) => {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && container.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={container}>
      <button
        type="button"
        className="btn"
        aria-expanded={open}
        aria-controls="feature-flags"
        onClick={() => setOpen((value) => !value)}
      >
        <Flag size={13} aria-hidden="true" /> <span className="max-sm:sr-only">Feature flags</span>
      </button>
      {open && (
        <div
          id="feature-flags"
          className="absolute right-0 top-full z-30 mt-2 w-60 rounded-lg border border-line-strong bg-raised p-3 shadow-2xl shadow-black/60"
        >
          <p className="label mb-2">Set by the server</p>
          {flags === null ? (
            <p className="text-muted">Unavailable while the server is offline.</p>
          ) : (
            <dl className="divide-y divide-line">
              {FLAG_KEYS.map((key) => (
                <div key={key} className="flex items-center justify-between py-1.5">
                  <dt>{FLAG_LABELS[key]}</dt>
                  <dd className={flags[key] ? "text-ok" : "text-faint"}>{flags[key] ? "On" : "Off"}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}
    </div>
  );
};

export const StudioHeader = ({ health, streamStatus }: Props) => {
  const engine = engineSummary(health);
  const live = streamStatus === "open";
  return (
    <header className="flex h-[52px] items-center gap-3 border-b border-line bg-panel px-4">
      <AudioLines size={20} className="text-ember" aria-hidden="true" />
      <h1 className="text-[15px] font-semibold tracking-tight">OpenMusic</h1>
      <span className="num text-[11px] text-faint">
        {window.openmusicDesktop?.appVersion ?? health?.version ?? ""}
      </span>
      <div className="ml-auto flex items-center gap-2">
        <span
          className="flex items-center gap-2 rounded-full border border-line px-2.5 py-1 text-[12px]"
          data-testid="engine-status"
          title={engine.detail}
        >
          <span className={`size-1.5 rounded-full ${engine.tone}`} aria-hidden="true" />
          {engine.label}
        </span>
        <span
          className={`flex items-center gap-1.5 px-1 text-[12px] ${live ? "text-volt" : "text-muted"}`}
          data-testid="sse-status"
          data-status={streamStatus}
          title="Track event stream"
        >
          {live ? <RadioTower size={14} aria-hidden="true" /> : <Radio size={14} aria-hidden="true" />}
          <span className="max-sm:sr-only">{STREAM_LABELS[streamStatus]}</span>
        </span>
        <FlagsPopover flags={health?.feature_flags ?? null} />
      </div>
    </header>
  );
};

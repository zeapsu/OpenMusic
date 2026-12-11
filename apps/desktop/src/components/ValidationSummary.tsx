import { CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import type { AbcValidation } from "../hooks/useAbcValidation";
import { formatTime } from "../lib/format";

const Fact = ({ name, value }: { readonly name: string; readonly value: string }) => (
  <div className="min-w-0">
    <dt className="label">{name}</dt>
    <dd className="num truncate text-[13px]">{value}</dd>
  </div>
);

export const ValidationSummary = ({ validation }: { readonly validation: AbcValidation }) => {
  if (validation.status === "empty") return null;
  if (validation.status === "unavailable") {
    return (
      <p role="status" className="flex gap-2 text-[12px] text-muted">
        <CircleAlert size={14} className="mt-px shrink-0" aria-hidden="true" />
        Score not checked. {validation.message}
      </p>
    );
  }
  if (validation.status === "checking") {
    return (
      <p role="status" className="flex items-center gap-2 text-[12px] text-muted">
        <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> Checking score
      </p>
    );
  }
  const { result } = validation;
  if (!result.valid) {
    const errors = result.errors.length > 0 ? result.errors : ["This score is not valid ABC notation."];
    return (
      <ul role="alert" className="space-y-1 text-[12px] text-bad" data-testid="abc-errors">
        {errors.map((error, index) => (
          <li key={index} className="flex gap-2">
            <CircleAlert size={14} className="mt-px shrink-0" aria-hidden="true" />
            <span className="break-words">{error}</span>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="flex items-start gap-3" data-testid="abc-valid">
      <CircleCheck size={15} className="mt-0.5 shrink-0 text-ok" aria-label="Valid score" />
      <dl className="grid flex-1 grid-cols-5 gap-2">
        <Fact name="Key" value={result.key ?? "–"} />
        <Fact name="Meter" value={result.meter ?? "–"} />
        <Fact name="BPM" value={result.bpm?.toString() ?? "–"} />
        <Fact name="Notes" value={result.note_count.toString()} />
        <Fact name="Length" value={formatTime(result.estimated_duration_secs)} />
      </dl>
    </div>
  );
};

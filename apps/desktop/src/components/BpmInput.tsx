import { useState } from "react";

const MIN = 20;
const MAX = 400;

interface Props {
  readonly value: number | null;
  readonly onChange: (bpm: number) => void;
}

/** Keeps partial typing local so "1", "12", "124" does not fight the prompt. */
export const BpmInput = ({ value, onChange }: Props) => {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      type="number"
      aria-label="BPM"
      className="field num !w-16 !px-2 !py-0.5 text-right"
      min={MIN}
      max={MAX}
      placeholder="Auto"
      value={draft ?? value?.toString() ?? ""}
      onChange={(event) => {
        setDraft(event.target.value);
        const next = event.target.valueAsNumber;
        if (Number.isInteger(next) && next >= MIN && next <= MAX) onChange(next);
      }}
      onBlur={() => setDraft(null)}
    />
  );
};

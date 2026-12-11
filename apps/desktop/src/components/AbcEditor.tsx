import { useRef } from "react";
import { type AbcTokenKind, errorLines, tokenizeAbcLine } from "../lib/abc";

interface Props {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly errors: ReadonlyArray<string>;
  readonly readOnly?: boolean;
  readonly placeholder?: string;
  readonly className?: string;
}

const TOKEN_COLORS: Record<AbcTokenKind, string> = {
  field: "text-volt",
  chord: "text-ember",
  bar: "text-faint",
  comment: "text-faint",
  text: "text-fg",
};

/** A textarea over a highlighted copy of its text, with a line-number gutter. */
export const AbcEditor = ({ id, label, value, onChange, errors, readOnly, placeholder, className }: Props) => {
  const backdrop = useRef<HTMLDivElement>(null);
  const lines = value.split("\n");
  const flagged = errorLines(errors);

  return (
    <div
      className={`relative overflow-hidden rounded-md border bg-ink focus-within:border-ember ${
        errors.length > 0 ? "border-bad/60" : "border-line"
      } ${className ?? ""}`}
    >
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div ref={backdrop} className="code-layer min-w-max">
          {lines.map((line, index) => (
            <div key={index} className={`relative h-5 ${flagged.has(index + 1) ? "bg-bad/15" : ""}`}>
              <span
                className={`absolute -left-11 w-8 text-right tabular-nums ${
                  flagged.has(index + 1) ? "text-bad" : "text-faint/70"
                }`}
              >
                {index + 1}
              </span>
              {tokenizeAbcLine(line).map((token, i) => (
                <span key={i} className={TOKEN_COLORS[token.kind]}>
                  {token.text}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
      <textarea
        id={id}
        aria-label={label}
        aria-invalid={errors.length > 0}
        className="code-layer relative block h-full w-full resize-none overflow-auto bg-transparent text-transparent caret-fg outline-none placeholder:text-faint"
        value={value}
        readOnly={readOnly}
        placeholder={placeholder}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(event) => onChange(event.target.value)}
        onScroll={({ currentTarget }) => {
          if (backdrop.current === null) return;
          backdrop.current.style.transform = `translate(${-currentTarget.scrollLeft}px, ${-currentTarget.scrollTop}px)`;
        }}
      />
    </div>
  );
};

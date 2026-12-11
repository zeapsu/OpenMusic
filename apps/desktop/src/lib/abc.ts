export type AbcTokenKind = "field" | "chord" | "bar" | "comment" | "text";

export interface AbcToken {
  readonly kind: AbcTokenKind;
  readonly text: string;
}

const MUSIC = /("[^"]*"?)|([|:\]]*\|[|:\]]*)|(%.*$)/g;

/** Splits one ABC line for display only; the server is the real parser. */
export const tokenizeAbcLine = (line: string): ReadonlyArray<AbcToken> => {
  if (line.startsWith("%")) return [{ kind: "comment", text: line }];
  if (/^[A-Za-z]:/.test(line)) {
    return [
      { kind: "field", text: line.slice(0, 2) },
      { kind: "text", text: line.slice(2) },
    ];
  }
  const tokens: AbcToken[] = [];
  let last = 0;
  for (const match of line.matchAll(MUSIC)) {
    if (match.index > last) tokens.push({ kind: "text", text: line.slice(last, match.index) });
    const kind = match[1] !== undefined ? "chord" : match[2] !== undefined ? "bar" : "comment";
    tokens.push({ kind, text: match[0] });
    last = match.index + match[0].length;
  }
  if (last < line.length) tokens.push({ kind: "text", text: line.slice(last) });
  return tokens;
};

/** Line numbers named by diagnostics such as "Line 7: …". */
export const errorLines = (errors: ReadonlyArray<string>): ReadonlySet<number> =>
  new Set(errors.flatMap((error) => [...error.matchAll(/\bline (\d+)/gi)].map((match) => Number(match[1]))));

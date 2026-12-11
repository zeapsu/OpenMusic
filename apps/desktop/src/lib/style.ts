export const STYLE_CHIPS = [
  "Warm Piano",
  "Nu-Disco",
  "Jazz-Funk",
  "Cyber Metal",
  "Lo-Fi",
  "88 BPM",
  "124 BPM",
  "Female Vocals",
  "Saxophone Solo",
] as const;

export const SECTION_TAGS = ["[Intro]", "[Verse]", "[Chorus]", "[Bridge]", "[Outro]"] as const;

const BPM = /\b(\d{2,3})\s*BPM\b/i;
/** Also matches a relative change such as "+16 BPM", sign included. */
const TEMPO = /(?:(?<!\w)[+-]\s*)?\b\d{1,3}\s*BPM\b/i;

const splitTerms = (style: string): string[] =>
  style
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term !== "");

export const bpmFromStyle = (style: string): number | null => {
  const match = BPM.exec(style);
  return match?.[1] === undefined ? null : Number(match[1]);
};

/** The style prompt carries the tempo, so there is a single place to set it. */
export const withBpm = (style: string, bpm: number): string =>
  TEMPO.test(style) ? style.replace(TEMPO, `${bpm} BPM`) : [...splitTerms(style), `${bpm} BPM`].join(", ");

export const hasTerm = (style: string, term: string): boolean =>
  splitTerms(style).some((entry) => entry.toLowerCase() === term.toLowerCase());

export const toggleTerm = (style: string, term: string): string => {
  if (hasTerm(style, term)) {
    return splitTerms(style)
      .filter((entry) => entry.toLowerCase() !== term.toLowerCase())
      .join(", ");
  }
  // A prompt carries one tempo, so a tempo term takes the place of another.
  return TEMPO.test(term) && TEMPO.test(style)
    ? style.replace(TEMPO, term)
    : [...splitTerms(style), term].join(", ");
};

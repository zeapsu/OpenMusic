export const formatTime = (seconds: number | null | undefined): string => {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "–:––";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/** Transport timecode with tenths, e.g. 0:07.3 */
export const formatTimecode = (seconds: number): string => {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return `${formatTime(safe)}.${Math.floor((safe * 10) % 10)}`;
};

export const fileNameFor = (title: string, version: number, extension: string): string => {
  const slug = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 60);
  return `${slug || "openmusic"}-v${version}.${extension}`;
};

/** Seeds stay within 32 bits so they survive JSON numbers exactly. */
export const MAX_SEED = 0xffff_ffff;

export const randomSeed = (): number => crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;

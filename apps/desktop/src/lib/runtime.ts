/** Surface exposed by electron/preload.ts. Absent in a plain browser. */
export interface OpenMusicDesktop {
  readonly apiBaseUrl: string;
  readonly platform: string;
  readonly appVersion: string;
}

declare global {
  interface Window {
    readonly openmusicDesktop?: OpenMusicDesktop;
  }
}

/** Empty means same origin: the Vite proxy or the server's static hosting. */
export const resolveApiBaseUrl = (): string => window.openmusicDesktop?.apiBaseUrl ?? "";

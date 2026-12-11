import type { Event, Session, WebContents, WebPreferences } from "electron";

interface WindowSecurityOptions {
  readonly preload: string;
  readonly apiOrigin: string;
  readonly appVersion: string;
}

/** The renderer gets no Node access and reaches the app only via the preload bridge. */
export const secureWebPreferences = ({ preload, apiOrigin, appVersion }: WindowSecurityOptions): WebPreferences => ({
  preload,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  additionalArguments: [`--openmusic-api-base-url=${apiOrigin}`, `--openmusic-app-version=${appVersion}`],
});

/** Only http pages of the studio itself. `blob:` URLs report their creator's origin, so check the scheme too. */
export const isAllowedNavigation = (rendererOrigin: string | null, url: string): boolean => {
  if (rendererOrigin === null || !URL.canParse(url)) return false;
  const { origin, protocol } = new URL(url);
  return protocol === "http:" && origin === rendererOrigin;
};

type GuardedContents = Pick<WebContents, "on" | "setWindowOpenHandler">;

/** Blocks foreign navigation, webviews and new windows for one webContents. */
export const guardWebContents = (contents: GuardedContents, rendererOrigin: () => string | null): void => {
  const blockForeign = (event: Event & { readonly url: string }) => {
    if (!isAllowedNavigation(rendererOrigin(), event.url)) event.preventDefault();
  };
  contents.on("will-navigate", blockForeign);
  contents.on("will-redirect", blockForeign);
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
};

type GuardedSession = Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">;

export const denyPermissions = (session: GuardedSession): void => {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
};

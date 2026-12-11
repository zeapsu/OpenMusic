import { EventEmitter } from "node:events";
import type { Session, WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { allocateLoopbackPort, mlxVariantFromEnv, parseOptionalPort } from "./config";
import { denyPermissions, guardWebContents, isAllowedNavigation, secureWebPreferences } from "./security";

const ORIGIN = "http://127.0.0.1:51234";

const FOREIGN = [
  "https://example.com/",
  "http://127.0.0.1:51235/",
  "http://localhost:51234/",
  "https://127.0.0.1:51234/",
  "http://127.0.0.1:51234@example.com/",
  "http://127.0.0.1.example.com:51234/",
  "file:///etc/passwd",
  "javascript:alert(1)",
  "data:text/html,hi",
  `blob:${ORIGIN}/0b6f`,
  "about:blank",
  "not a url",
  "",
];

/** A webContents whose events the test raises by hand. */
const fakeContents = () => {
  const emitter = new EventEmitter();
  let openHandler: Parameters<WebContents["setWindowOpenHandler"]>[0] | null = null;
  const contents = {
    on: emitter.on.bind(emitter),
    setWindowOpenHandler: (handler: typeof openHandler) => {
      openHandler = handler;
    },
  } as unknown as WebContents;
  return {
    contents,
    blocks: (event: string, url: string) => {
      const preventDefault = vi.fn();
      emitter.emit(event, { url, preventDefault });
      return preventDefault.mock.calls.length > 0;
    },
    open: (url: string) => openHandler?.({ url } as Electron.HandlerDetails),
  };
};

const fakeSession = () => {
  const setPermissionRequestHandler = vi.fn<Session["setPermissionRequestHandler"]>();
  const setPermissionCheckHandler = vi.fn<Session["setPermissionCheckHandler"]>();
  return { setPermissionRequestHandler, setPermissionCheckHandler };
};

const expectPermissionsDenied = ({ setPermissionRequestHandler, setPermissionCheckHandler }: ReturnType<typeof fakeSession>) => {
  const decide = vi.fn();
  const request = setPermissionRequestHandler.mock.calls[0]?.[0] as ((...args: unknown[]) => void) | undefined;
  const check = setPermissionCheckHandler.mock.calls[0]?.[0] as ((...args: unknown[]) => boolean) | undefined;
  request?.(null, "media", decide);
  expect(decide).toHaveBeenCalledExactlyOnceWith(false);
  expect(check?.(null, "media", ORIGIN, {})).toBe(false);
};

describe("secureWebPreferences", () => {
  it("isolates and sandboxes the renderer, without Node", () => {
    expect(
      secureWebPreferences({ preload: "/app/preload.cjs", apiOrigin: "http://127.0.0.1:8787", appVersion: "0.1.0" }),
    ).toStrictEqual({
      preload: "/app/preload.cjs",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      additionalArguments: ["--openmusic-api-base-url=http://127.0.0.1:8787", "--openmusic-app-version=0.1.0"],
    });
  });
});

describe("isAllowedNavigation", () => {
  it.each([`${ORIGIN}/`, `${ORIGIN}/index.html?a=1#b`])("allows the studio's own %s", (url) => {
    expect(isAllowedNavigation(ORIGIN, url)).toBe(true);
  });

  it.each(FOREIGN)("blocks %j", (url) => {
    expect(isAllowedNavigation(ORIGIN, url)).toBe(false);
  });

  it("blocks everything until the renderer origin is known", () => {
    expect(isAllowedNavigation(null, `${ORIGIN}/`)).toBe(false);
    expect(isAllowedNavigation("null", "data:text/html,hi")).toBe(false);
  });
});

describe("guardWebContents", () => {
  it.each(["will-navigate", "will-redirect"])("prevents a foreign %s and allows the studio's own", (event) => {
    const { contents, blocks } = fakeContents();
    let origin: string | null = null;
    guardWebContents(contents, () => origin);
    expect(blocks(event, `${ORIGIN}/`)).toBe(true);
    origin = ORIGIN;
    expect(blocks(event, `${ORIGIN}/`)).toBe(false);
    for (const url of FOREIGN) expect(blocks(event, url)).toBe(true);
  });

  it("prevents webviews and denies every new window", () => {
    const { contents, blocks, open } = fakeContents();
    guardWebContents(contents, () => ORIGIN);
    expect(blocks("will-attach-webview", `${ORIGIN}/`)).toBe(true);
    expect(open(`${ORIGIN}/`)).toEqual({ action: "deny" });
    expect(open("https://example.com/")).toEqual({ action: "deny" });
  });
});

describe("denyPermissions", () => {
  it("refuses permission requests and checks", () => {
    const session = fakeSession();
    denyPermissions(session);
    expectPermissionsDenied(session);
  });
});

describe("main process", () => {
  beforeEach(() => vi.resetModules());

  it("creates its window with these preferences and guards every webContents", async () => {
    const appEvents = new EventEmitter();
    const session = fakeSession();
    const icon = { isEmpty: () => false };
    const createFromPath = vi.fn().mockReturnValueOnce({ isEmpty: () => true }).mockReturnValue(icon);
    const setIcon = vi.fn();
    const windowOptions = vi.fn();
    const loadURL = vi.fn((_url: string) => Promise.resolve());
    const showErrorBox = vi.fn();
    class BrowserWindow {
      static getAllWindows = () => [];
      once = vi.fn();
      loadURL = loadURL;
      constructor(options: unknown) {
        windowOptions(options);
      }
    }
    vi.doMock("electron", () => ({
      app: {
        dock: { setIcon },
        on: appEvents.on.bind(appEvents),
        getVersion: () => "0.1.0",
        getPath: () => "/tmp",
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        quit: vi.fn(),
      },
      BrowserWindow,
      dialog: { showErrorBox },
      nativeImage: { createFromPath },
      session: { defaultSession: session },
    }));
    vi.doMock("./staticServer", () => ({ startStaticServer: () => Promise.resolve({ origin: ORIGIN }) }));
    vi.stubEnv("OPENMUSIC_API_URL", "http://127.0.0.1:8787");
    vi.stubEnv("OPENMUSIC_DEV_URL", "");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN", "");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN_MLX", "");

    await import("./main");
    await vi.waitFor(() => expect(loadURL).toHaveBeenCalledExactlyOnceWith(`${ORIGIN}/`));
    expect(showErrorBox).not.toHaveBeenCalled();
    expect(createFromPath).toHaveBeenNthCalledWith(1, expect.stringMatching(/[/\\]dist[/\\]icon\.png$/));
    expect(createFromPath).toHaveBeenNthCalledWith(2, expect.stringMatching(/[/\\]public[/\\]icon\.png$/));
    if (process.platform === "darwin") expect(setIcon).toHaveBeenCalledExactlyOnceWith(icon);
    else expect(setIcon).not.toHaveBeenCalled();
    expect(windowOptions.mock.calls[0]?.[0]).toMatchObject({
      icon,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    expectPermissionsDenied(session);

    const { contents, blocks, open } = fakeContents();
    appEvents.emit("web-contents-created", {}, contents);
    expect(blocks("will-navigate", `${ORIGIN}/`)).toBe(false);
    expect(blocks("will-navigate", "https://example.com/")).toBe(true);
    expect(blocks("will-redirect", "https://example.com/")).toBe(true);
    expect(open(`${ORIGIN}/`)).toEqual({ action: "deny" });
    vi.unstubAllEnvs();
    vi.doUnmock("electron");
    vi.doUnmock("./staticServer");
  });
});

describe("electron MLX launcher config", () => {
  it("validates MLX variants and optional ports", () => {
    expect(mlxVariantFromEnv({})).toBe("8bit");
    expect(mlxVariantFromEnv({ YUE2_MLX_VARIANT: "4bit" })).toBe("4bit");
    expect(mlxVariantFromEnv({ YUE2_MLX_VARIANT: "bf16" })).toBe("bf16");
    expect(() => mlxVariantFromEnv({ YUE2_MLX_VARIANT: "2bit" })).toThrow();

    expect(parseOptionalPort("OPENMUSIC_WORKER_PORT", undefined)).toBeNull();
    expect(parseOptionalPort("OPENMUSIC_WORKER_PORT", "8790")).toBe(8790);
    expect(() => parseOptionalPort("OPENMUSIC_WORKER_PORT", "0")).toThrow();
    expect(() => parseOptionalPort("OPENMUSIC_WORKER_PORT", "99999")).toThrow();
    expect(() => parseOptionalPort("OPENMUSIC_WORKER_PORT", "8790;rm")).toThrow();
  });

  it("allocates a free loopback port", async () => {
    const port = await allocateLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
  });

  it("holds repeated before-quit until children stop and cancels startup spawns on early quit", async () => {
    vi.resetModules();
    const appEvents = new EventEmitter();
    const session = fakeSession();
    const quit = vi.fn();
    let releasePort!: (port: number) => void;
    const spawnMock = vi.fn();

    class BrowserWindow {
      static getAllWindows = () => [];
      once = vi.fn();
      loadURL = vi.fn(() => Promise.resolve());
    }

    vi.doMock("electron", () => ({
      app: {
        on: appEvents.on.bind(appEvents),
        getVersion: () => "0.1.0",
        getPath: () => "/tmp",
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        quit,
      },
      BrowserWindow,
      dialog: { showErrorBox: vi.fn() },
      session: { defaultSession: session },
    }));
    vi.doMock("node:child_process", () => ({ spawn: spawnMock }));
    vi.doMock("./staticServer", () => ({ startStaticServer: () => Promise.resolve({ origin: ORIGIN }) }));
    vi.doMock("./config", async () => {
      const actual = await vi.importActual<typeof import("./config")>("./config");
      return {
        ...actual,
        findWorkerDir: () => "/tmp/worker",
        findWorkerPython: () => "/tmp/worker/.venv/bin/python",
        findServerBinary: () => "/tmp/openmusic-server",
        allocateLoopbackPort: () => new Promise<number>((resolve) => {
          releasePort = resolve;
        }),
      };
    });
    vi.stubEnv("OPENMUSIC_API_URL", "http://127.0.0.1:8787");
    vi.stubEnv("OPENMUSIC_DEV_URL", "");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN", "1");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN_MLX", "1");

    await import("./main");
    await vi.waitFor(() => expect(releasePort).toBeTypeOf("function"));

    // Quit while allocateLoopbackPort is still pending: neither worker nor server may spawn.
    const earlyQuit = { preventDefault: vi.fn() };
    appEvents.emit("before-quit", earlyQuit);
    releasePort(55123);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spawnMock).not.toHaveBeenCalled();

    vi.unstubAllEnvs();
    vi.doUnmock("electron");
    vi.doUnmock("node:child_process");
    vi.doUnmock("./staticServer");
    vi.doUnmock("./config");
  });

  it("blocks a second before-quit while the first child shutdown is still draining", async () => {
    vi.resetModules();
    const appEvents = new EventEmitter();
    const session = fakeSession();
    const quit = vi.fn();
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn(),
    });

    class BrowserWindow {
      static getAllWindows = () => [];
      once = vi.fn();
      loadURL = vi.fn(() => Promise.resolve());
    }

    vi.doMock("electron", () => ({
      app: {
        on: appEvents.on.bind(appEvents),
        getVersion: () => "0.1.0",
        getPath: () => "/tmp",
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        quit,
      },
      BrowserWindow,
      dialog: { showErrorBox: vi.fn() },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      session: { defaultSession: session },
    }));
    vi.doMock("node:child_process", () => ({ spawn: vi.fn(() => fakeChild) }));
    vi.doMock("./staticServer", () => ({ startStaticServer: () => Promise.resolve({ origin: ORIGIN }) }));
    vi.doMock("./config", async () => {
      const actual = await vi.importActual<typeof import("./config")>("./config");
      return {
        ...actual,
        findWorkerDir: () => "/tmp/worker",
        findWorkerPython: () => "/tmp/worker/.venv/bin/python",
        allocateLoopbackPort: () => Promise.resolve(55124),
      };
    });
    vi.stubEnv("OPENMUSIC_API_URL", "http://127.0.0.1:8787");
    vi.stubEnv("OPENMUSIC_DEV_URL", "");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN", "");
    vi.stubEnv("OPENMUSIC_AUTO_SPAWN_MLX", "1");

    await import("./main");
    await vi.waitFor(() => expect(fakeChild.listenerCount("exit")).toBeGreaterThan(0));

    const firstQuit = { preventDefault: vi.fn() };
    appEvents.emit("before-quit", firstQuit);
    expect(firstQuit.preventDefault).toHaveBeenCalledOnce();
    expect(fakeChild.kill).toHaveBeenCalledWith("SIGTERM");

    // Second Cmd+Q while child has not yet exited must ALSO be prevented.
    const secondQuit = { preventDefault: vi.fn() };
    appEvents.emit("before-quit", secondQuit);
    expect(secondQuit.preventDefault).toHaveBeenCalledOnce();

    // Once the child exits, shutdown completes and re-triggers app.quit().
    fakeChild.exitCode = 0;
    fakeChild.emit("exit", 0, null);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());

    const finalQuit = { preventDefault: vi.fn() };
    appEvents.emit("before-quit", finalQuit);
    expect(finalQuit.preventDefault).not.toHaveBeenCalled();

    vi.unstubAllEnvs();
    vi.doUnmock("electron");
    vi.doUnmock("node:child_process");
    vi.doUnmock("./staticServer");
    vi.doUnmock("./config");
  });
});

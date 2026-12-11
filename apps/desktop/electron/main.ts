import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { app, BrowserWindow, dialog, nativeImage, type NativeImage, session } from "electron";
import {
  allocateLoopbackPort,
  apiUrlFromEnv,
  devUrlFromEnv,
  findServerBinary,
  findWorkerDir,
  findWorkerPython,
  mlxVariantFromEnv,
  parseOptionalPort,
} from "./config";
import { denyPermissions, guardWebContents, secureWebPreferences } from "./security";
import { startStaticServer } from "./staticServer";

const SHUTDOWN_GRACE_MS = 3000;

/** apps/desktop, from dist-electron/main.cjs. */
const appRoot = path.resolve(__dirname, "..");

let serverProcess: ChildProcess | null = null;
let workerProcess: ChildProcess | null = null;
let rendererOrigin: string | null = null;
let quitting = false;
let shutdownPromise: Promise<void> | null = null;
let shutdownComplete = false;

const spawnMlxWorker = async (): Promise<URL | null> => {
  const workerDir = findWorkerDir(process.env, appRoot);
  const pythonBin = findWorkerPython(process.env, workerDir);
  const variant = mlxVariantFromEnv(process.env);
  const port = parseOptionalPort("OPENMUSIC_WORKER_PORT", process.env.OPENMUSIC_WORKER_PORT) ?? (await allocateLoopbackPort());
  if (quitting) return null;
  const workerUrl = new URL(`http://127.0.0.1:${port}`);

  const args = [
    "-m",
    "openmusic_yue2_worker",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--mode",
    "mlx",
    "--mlx-variant",
    variant,
  ];
  const child = spawn(pythonBin, args, {
    cwd: workerDir,
    shell: false,
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      YUE2_WORKER_MODE: "mlx",
      YUE2_MLX_VARIANT: variant,
    },
  });
  workerProcess = child;
  const report = (detail: string) => {
    if (workerProcess === child) workerProcess = null;
    if (!quitting) dialog.showErrorBox("The YuE2 MLX worker stopped", detail);
  };
  child.once("error", (error) => report(error.message));
  child.once("exit", (code, signal) => report(`openmusic-yue2-worker exited with ${signal ?? `code ${code}`}.`));
  return workerUrl;
};

const spawnServer = (apiUrl: URL, workerUrl: URL | null): void => {
  if (quitting) return;
  const binary = findServerBinary(process.env, appRoot);
  const dataDir = process.env.OPENMUSIC_DATA_DIR || path.join(app.getPath("userData"), "data");
  mkdirSync(dataDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENMUSIC_HOST: apiUrl.hostname,
    OPENMUSIC_PORT: apiUrl.port || "80",
    OPENMUSIC_DATA_DIR: dataDir,
  };
  if (workerUrl !== null) {
    env.OPENMUSIC_ENGINE = "yue2";
    env.OPENMUSIC_YUE2_URL = workerUrl.origin;
  }
  const child = spawn(binary, [], {
    shell: false,
    stdio: ["ignore", "inherit", "inherit"],
    env,
  });
  serverProcess = child;
  const report = (detail: string) => {
    if (serverProcess === child) serverProcess = null;
    if (!quitting) dialog.showErrorBox("The OpenMusic server stopped", detail);
  };
  child.once("error", (error) => report(error.message));
  child.once("exit", (code, signal) => report(`openmusic-server exited with ${signal ?? `code ${code}`}.`));
};

/** SIGTERM first, SIGKILL if the child has not exited within the grace period. */
const stopChild = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => child.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });

const createWindow = (origin: string, apiUrl: URL, icon: NativeImage | undefined): void => {
  if (quitting) return;
  const window = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: "#0a0a0c",
    title: "OpenMusic Studio",
    icon,
    webPreferences: secureWebPreferences({
      preload: path.join(__dirname, "preload.cjs"),
      apiOrigin: apiUrl.origin,
      appVersion: app.getVersion(),
    }),
  });
  window.once("ready-to-show", () => window.show());
  window.loadURL(`${origin}/`).catch((error: unknown) => {
    dialog.showErrorBox("OpenMusic could not load", error instanceof Error ? error.message : String(error));
  });
};

// Applies to every webContents, so no later window can skip these rules.
app.on("web-contents-created", (_event, contents) => guardWebContents(contents, () => rendererOrigin));

const resolveApiUrl = async (): Promise<URL> => {
  if (process.env.OPENMUSIC_API_URL) return apiUrlFromEnv(process.env);
  if (process.env.OPENMUSIC_EPHEMERAL_PORTS === "1") {
    const port = await allocateLoopbackPort();
    return new URL(`http://127.0.0.1:${port}`);
  }
  return apiUrlFromEnv(process.env);
};

const start = async (): Promise<void> => {
  const apiUrl = await resolveApiUrl();
  if (quitting) return;
  const devUrl = devUrlFromEnv(process.env);

  denyPermissions(session.defaultSession);

  let workerUrl: URL | null = null;
  if (process.env.OPENMUSIC_AUTO_SPAWN_MLX === "1") {
    workerUrl = await spawnMlxWorker();
    if (quitting) return;
  }
  if (process.env.OPENMUSIC_AUTO_SPAWN === "1") {
    spawnServer(apiUrl, workerUrl);
  }

  const origin = devUrl?.origin ?? (await startStaticServer(path.join(appRoot, "dist"))).origin;
  if (quitting) return;
  rendererOrigin = origin;
  let icon = nativeImage.createFromPath(path.join(appRoot, "dist", "icon.png"));
  if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(appRoot, "public", "icon.png"));
  const windowIcon = !icon.isEmpty() ? icon : undefined;
  if (process.platform === "darwin" && windowIcon !== undefined) app.dock?.setIcon(windowIcon);
  createWindow(origin, apiUrl, windowIcon);
  app.on("activate", () => {
    if (!quitting && BrowserWindow.getAllWindows().length === 0) createWindow(origin, apiUrl, windowIcon);
  });
};

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  quitting = true;
  if (shutdownComplete) return;
  if (shutdownPromise !== null) {
    // Keep blocking repeated Cmd+Q until the active graceful/SIGKILL shutdown finishes.
    event.preventDefault();
    return;
  }
  const children = [serverProcess, workerProcess].filter((child): child is ChildProcess => child !== null);
  serverProcess = null;
  workerProcess = null;
  if (children.length === 0) {
    shutdownComplete = true;
    return;
  }
  event.preventDefault();
  shutdownPromise = Promise.all(children.map(stopChild)).then(() => {
    shutdownComplete = true;
    app.quit();
  });
});

if (app.requestSingleInstanceLock()) {
  app.on("second-instance", () => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => {
      dialog.showErrorBox("OpenMusic could not start", error instanceof Error ? error.message : String(error));
      app.quit();
    });
} else {
  app.quit();
}

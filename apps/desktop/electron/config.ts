import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const DEFAULT_API_URL = "http://127.0.0.1:8787";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const MLX_VARIANTS = new Set(["8bit", "4bit", "bf16"]);

/** Accepts only a plain http loopback origin; throws with a readable reason. */
export const parseLoopbackUrl = (name: string, value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`${name} must be http://127.0.0.1 or http://localhost.`);
  }
  if (url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error(`${name} must contain only a scheme, host and port.`);
  }
  return url;
};

export const apiUrlFromEnv = (env: NodeJS.ProcessEnv): URL =>
  parseLoopbackUrl("OPENMUSIC_API_URL", env.OPENMUSIC_API_URL || DEFAULT_API_URL);

/** Set only to load a running Vite dev server instead of the built renderer. */
export const devUrlFromEnv = (env: NodeJS.ProcessEnv): URL | null =>
  env.OPENMUSIC_DEV_URL ? parseLoopbackUrl("OPENMUSIC_DEV_URL", env.OPENMUSIC_DEV_URL) : null;

export const parseOptionalPort = (name: string, value: string | undefined): number | null => {
  if (!value) return null;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a port number between 1 and 65535.`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be a port number between 1 and 65535.`);
  }
  return port;
};

export const allocateLoopbackPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a local loopback port.")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });

export const mlxVariantFromEnv = (env: NodeJS.ProcessEnv): string => {
  const variant = env.YUE2_MLX_VARIANT || "8bit";
  if (!MLX_VARIANTS.has(variant)) {
    throw new Error(`YUE2_MLX_VARIANT must be one of 8bit, 4bit, bf16 (got ${variant}).`);
  }
  return variant;
};

export const findServerBinary = (env: NodeJS.ProcessEnv, appRoot: string): string => {
  const executable = process.platform === "win32" ? "openmusic-server.exe" : "openmusic-server";
  const candidates = env.OPENMUSIC_SERVER_BIN
    ? [path.resolve(env.OPENMUSIC_SERVER_BIN)]
    : ["release", "debug"].map((profile) => path.resolve(appRoot, "../../target", profile, executable));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error(`openmusic-server was not found. Looked in: ${candidates.join(", ")}`);
  return found;
};

export const findWorkerDir = (env: NodeJS.ProcessEnv, appRoot: string): string => {
  const candidate = env.OPENMUSIC_WORKER_DIR
    ? path.resolve(env.OPENMUSIC_WORKER_DIR)
    : path.resolve(appRoot, "../../services/yue2-worker");
  if (!existsSync(candidate)) {
    throw new Error(`YuE2 worker directory was not found at ${candidate}.`);
  }
  return candidate;
};

export const findWorkerPython = (env: NodeJS.ProcessEnv, workerDir: string): string => {
  const executable = process.platform === "win32" ? "python.exe" : "python";
  const candidates = env.OPENMUSIC_MLX_PYTHON_BIN
    ? [path.resolve(env.OPENMUSIC_MLX_PYTHON_BIN)]
    : [path.join(workerDir, ".venv", process.platform === "win32" ? "Scripts" : "bin", executable)];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      `MLX worker Python environment was not found. Run scripts/install-macos-app.sh or uv sync --extra mlx in ${workerDir}.`,
    );
  }
  return found;
};

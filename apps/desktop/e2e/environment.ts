import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const listen = (): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const portOf = (server: Server): number => {
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("No listening address");
  return address.port;
};

/** Distinct free loopback ports: all are held open before any is released. */
export const freeLoopbackPorts = async (count: number): Promise<ReadonlyArray<number>> => {
  const servers = await Promise.all(Array.from({ length: count }, listen));
  const ports = servers.map(portOf);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
};

export interface E2eEnvironment {
  readonly apiPort: number;
  readonly studioPort: number;
  readonly dataDir: string;
}

const KEY = "OPENMUSIC_E2E_ENVIRONMENT";

/**
 * Ports and a data directory used by this run alone. Playwright loads its config
 * again in every worker, which inherits the runner's choice through `env`.
 */
export const e2eEnvironment = async (env: NodeJS.ProcessEnv): Promise<E2eEnvironment> => {
  const inherited = env[KEY];
  if (inherited !== undefined) return JSON.parse(inherited) as E2eEnvironment;
  const [apiPort, studioPort] = await freeLoopbackPorts(2);
  if (apiPort === undefined || studioPort === undefined) throw new Error("No free loopback ports");
  const dataDir = mkdtempSync(path.join(tmpdir(), "openmusic-e2e-"));
  process.once("exit", () => rmSync(dataDir, { recursive: true, force: true }));
  const created: E2eEnvironment = { apiPort, studioPort, dataDir };
  env[KEY] = JSON.stringify(created);
  return created;
};

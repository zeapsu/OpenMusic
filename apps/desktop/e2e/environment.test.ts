import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { e2eEnvironment, freeLoopbackPorts } from "./environment";

const dirs: string[] = [];
const create = async (env: NodeJS.ProcessEnv) => {
  const created = await e2eEnvironment(env);
  dirs.push(created.dataDir);
  return created;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const canListen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

describe("freeLoopbackPorts", () => {
  it("returns distinct unprivileged ports that can be bound", async () => {
    const ports = await freeLoopbackPorts(8);
    expect(new Set(ports).size).toBe(8);
    for (const port of ports) {
      expect(port).toBeGreaterThan(1023);
      expect(await canListen(port)).toBe(true);
    }
  });

  it("never returns a port that is already in use", async () => {
    const held = createServer();
    await new Promise<void>((resolve) => held.listen(0, "127.0.0.1", resolve));
    const address = held.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    expect(await freeLoopbackPorts(16)).not.toContain(port);
    await new Promise((resolve) => held.close(resolve));
  });
});

describe("e2eEnvironment", () => {
  it("gives each run its own ports and data directory", async () => {
    const a = await create({});
    const b = await create({});
    expect(a.apiPort).not.toBe(a.studioPort);
    expect(a.dataDir).not.toBe(b.dataDir);
    expect(existsSync(a.dataDir)).toBe(true);
  });

  it("reuses the runner's choice in worker processes", async () => {
    const env: NodeJS.ProcessEnv = {};
    const runner = await create(env);
    expect(await e2eEnvironment({ ...env })).toEqual(runner);
  });
});

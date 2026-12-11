import { contextBridge } from "electron";
import type { OpenMusicDesktop } from "../src/lib/runtime";

const argument = (name: string): string => {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? "";
};

const bridge: OpenMusicDesktop = {
  apiBaseUrl: argument("openmusic-api-base-url"),
  platform: process.platform,
  appVersion: argument("openmusic-app-version"),
};

contextBridge.exposeInMainWorld("openmusicDesktop", bridge);

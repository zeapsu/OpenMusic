import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";

const apiTarget = process.env.OPENMUSIC_API_URL ?? "http://127.0.0.1:8787";
// Same-origin `/api` in the browser, so the UI needs no server CORS setup.
const proxy: Record<string, ProxyOptions> = {
  "/api": {
    target: apiTarget,
    changeOrigin: true,
    configure: (server) => {
      // Node holds response headers until the first body byte, which would keep
      // an idle event stream from ever opening.
      server.on("proxyRes", (_upstream, _request, response) => {
        setImmediate(() => {
          if (!response.headersSent) response.flushHeaders();
        });
      });
    },
  },
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' http://127.0.0.1:* http://localhost:*",
  "media-src 'self' http://127.0.0.1:* http://localhost:*",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Build only: the dev server needs inline scripts for React Fast Refresh. */
const contentSecurityPolicy = (): Plugin => ({
  name: "openmusic-csp",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: CSP },
      injectTo: "head-prepend",
    },
  ],
});

export default defineConfig({
  plugins: [react(), tailwindcss(), contentSecurityPolicy()],
  server: { host: "127.0.0.1", port: 5173, strictPort: true, proxy },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true, proxy },
  build: { target: "es2023", sourcemap: false },
  test: {
    environment: "jsdom",
    include: ["{src,electron,e2e}/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
  },
});

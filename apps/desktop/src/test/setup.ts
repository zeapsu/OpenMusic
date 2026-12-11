import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

class ResizeObserverStub implements ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
// Assigned directly, so a test's `vi.unstubAllGlobals` does not remove it.
globalThis.ResizeObserver = ResizeObserverStub;
// jsdom has no canvas or media backend.
HTMLCanvasElement.prototype.getContext = () => null;
Element.prototype.scrollIntoView = () => {};
Object.defineProperty(HTMLMediaElement.prototype, "error", { get: () => null, configurable: true });
HTMLMediaElement.prototype.load = () => {};
HTMLMediaElement.prototype.pause = () => {};
HTMLMediaElement.prototype.play = () => Promise.resolve();

afterEach(cleanup);

// Which page loads the generated service worker answers with the app shell
// (the workbox options in vite.config.ts, as handed to the PWA plugin).
import type { VitePWAOptions } from "vite-plugin-pwa";
import { expect, it, vi } from "vitest";
import config from "../../vite.config";

const pwa = vi.hoisted(() => ({ options: {} as Partial<VitePWAOptions> }));
vi.mock("vite-plugin-pwa", () => ({ VitePWA: (o: Partial<VitePWAOptions>) => ((pwa.options = o), []) }));

it.each([
  ["/", true],
  ["/desk/orders", true],
  ["/orders/6f1c2a9e-1b2c-4d5e-8f90-123456789abc?from=push", true],
  ["/_indexer/receipts/6f1c2a9e-1b2c-4d5e-8f90-123456789abc?t=token", false],
  ["/_rpc", false],
  ["/_bundler/rpc", false],
])("opening %s gets the app shell: %s", async (url, shell) => {
  await config({ mode: "test", command: "build" });
  const { navigateFallback, navigateFallbackDenylist = [] } = pwa.options.workbox!;
  expect(navigateFallback).toBe("/index.html");
  // Workbox tests each pattern against the path with its query.
  expect(!navigateFallbackDenylist.some((re) => re.test(url))).toBe(shell);
});

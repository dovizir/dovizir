import { defineConfig } from "vitest/config";
import path from "node:path";

// Vitest suites only (*.test.ts / *.test.tsx). The *.test.mjs files are plain
// node scripts run by `npm run check`, not vitest suites.
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
  },
});

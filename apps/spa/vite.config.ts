import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";
import path from "node:path";

// Client-rendered SPA + PWA — no SSR (this is a per-user authed wallet app; SSR
// buys nothing and the offline-notes feature wants a service worker). See
// dovizir-review-loop-vite-pwa design note.
export default defineConfig(({ mode }) => {
  // @dovizir/sdk reads process.env.NEXT_PUBLIC_*; expose those from .env as a
  // literal object so `process.env.X` resolves (and unknown keys are undefined,
  // not a ReferenceError). NODE_ENV included for libs that branch on it.
  const nextEnv = loadEnv(mode, process.cwd(), ["NEXT_PUBLIC_"]);
  const processEnv = {
    NODE_ENV: mode === "production" ? "production" : "development",
    ...nextEnv,
  };

  // lib/indexer.ts falls back to http://127.0.0.1:4000 — right for `vite dev`,
  // silently wrong in a published bundle (every desk/ledger call would hit the
  // visitor's own machine). A production build for a real chain (any
  // NEXT_PUBLIC_CHAIN_ID other than the 31337 anvil) must set it; a bare local
  // `vite build` only gets a loud warning.
  if (mode === "production" && !nextEnv.NEXT_PUBLIC_INDEXER_URL) {
    const chain = nextEnv.NEXT_PUBLIC_CHAIN_ID;
    const msg =
      "NEXT_PUBLIC_INDEXER_URL is unset: the bundle will call the indexer at http://127.0.0.1:4000.";
    if (chain && chain !== "31337") {
      throw new Error(`${msg} Refusing a production build for chain ${chain}; set it (e.g. /_indexer).`);
    }
    console.warn(`\n\x1b[33mWARNING: ${msg} Fine for a local check, wrong for any deployment.\x1b[0m\n`);
  }

  return {
  define: {
    // Its own entry, so a build with the flag off drops the feature's chunks.
    "process.env.NEXT_PUBLIC_FEATURE_DONOR_PLEDGES": JSON.stringify(nextEnv.NEXT_PUBLIC_FEATURE_DONOR_PLEDGES ?? ""),
    "process.env": JSON.stringify(processEnv),
  },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.svg", "logo.svg"],
      manifest: {
        name: "Dovizir",
        short_name: "Dovizir",
        description: "Everyday P2P payments, backed 1:1",
        theme_color: "#2196F3",
        background_color: "#FFFFFF",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
          { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      workbox: {
        // App shell precache; runtime cache for the indexer/RPC is added later.
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        navigateFallback: "/index.html",
        // /_indexer, /_rpc and /_bundler are the server's: a receipt opens as a
        // page load and must reach the indexer, not get the app shell.
        navigateFallbackDenylist: [/^\/_/],
        // Web push handlers (push, notificationclick) live in a classic script
        // the generated SW imports; generateSW keeps owning the precache.
        importScripts: ["/push-sw.js"],
        // The main chunk carries all 8 message catalogues (~1.5 MB raw) and
        // crossed Workbox's 2 MiB default with the toman screens. Keep it
        // precached (offline shell) until the catalogues load per locale.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // Ported components import hooks from "next-intl"; redirect to the
      // use-intl shim so they work unchanged in the SPA.
      "next-intl": path.resolve(__dirname, "src/i18n/next-intl-shim.ts"),
      // next/link + next/navigation → react-router shims (see lib/shims).
      "next/link": path.resolve(__dirname, "src/lib/shims/next-link.tsx"),
      "next/navigation": path.resolve(__dirname, "src/lib/shims/next-navigation.ts"),
    },
  },
  server: { port: 3200, host: true },
  preview: { port: 3200, host: true },
  };
});

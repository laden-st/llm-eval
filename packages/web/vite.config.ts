import solid from "@solidjs/vite-plugin";
import tailwind from "@tailwindcss/vite";
import { defineConfig } from "vite";

/** Where `llm-eval serve` listens. It only answers a `Host` with its own port, so `changeOrigin` is needed. */
const SERVE = "http://127.0.0.1:4173";

export default defineConfig({
  plugins: [solid(), tailwind()],
  // The CSP of the server allows files only, so nothing may become a `data:` URL.
  build: { assetsInlineLimit: 0 },
  server: { proxy: { "/api": { target: SERVE, changeOrigin: true } } },
});

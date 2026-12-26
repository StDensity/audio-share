import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const devOrigin = process.env.CONTROL_DEV_ORIGIN || "http://127.0.0.1:8090";

export default defineConfig({
  base: "/static/",
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "../static",
    assetsDir: "assets",
    emptyOutDir: false,
    sourcemap: false,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": devOrigin,
      "/stream": devOrigin,
      "/healthz": devOrigin,
      "/login": devOrigin,
      "/desktop": devOrigin,
    },
  },
});

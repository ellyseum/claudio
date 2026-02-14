import { defineConfig } from "vite";
import path from "path";

export default defineConfig({
  root: __dirname,
  build: {
    outDir: path.resolve(__dirname, "../../dist/web"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    proxy: {
      "/api": { target: "https://localhost:3100", secure: false },
      "/ws": { target: "wss://localhost:3100", ws: true, secure: false },
      "/mcp": { target: "https://localhost:3100", secure: false },
    },
  },
});

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Renderer only: plain static files loaded from disk by Electron (base "./").
export default defineConfig({
  root: "src/renderer",
  base: "./",
  plugins: [react()],
  build: { outDir: "../../dist/renderer", emptyOutDir: true, target: "chrome140" },
});

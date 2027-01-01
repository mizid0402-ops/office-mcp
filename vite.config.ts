import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  plugins: [viteSingleFile()],
  root: "src/app",
  build: {
    outDir: "../../dist/app",
    emptyOutDir: true,
    cssMinify: true,
    minify: true,
    rollupOptions: { input: "src/app/window.html" },
  },
});

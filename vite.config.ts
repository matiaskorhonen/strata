import { defineConfig } from "vitest/config";

export default defineConfig({
  // Relative asset URLs so dist/ can be served from any path.
  base: "./",
  build: {
    target: "es2022",
    // public/ (BIOS images and the guest's 9p store) is copied verbatim.
    copyPublicDir: true,
    // v86 and ghostty-web (which inlines its wasm) are about 1 MB together.
    chunkSizeWarningLimit: 1500,
  },
  test: {
    include: ["tests/unit/**/*.test.ts"],
  },
});

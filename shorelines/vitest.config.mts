import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Mirrors tsconfig's paths: core imports the config through this alias.
      "@wedding/config": fileURLToPath(
        new URL("./src/content/wedding.config.ts", import.meta.url)
      ),
    },
  },
  test: {
    environment: "node",
    hookTimeout: 30_000,
    testTimeout: 15_000,
  },
});

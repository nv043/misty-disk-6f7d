import { defineConfig } from "vitest/config";

// Unit tests run in plain Node: they cover pure functions only, so the
// Cloudflare and React plugins from vite.config.ts aren't needed here.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node"
  }
});

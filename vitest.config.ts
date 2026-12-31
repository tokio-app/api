import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
      miniflare: {
        bindings: {
          HOST: "api.test",
          ROBLOX_API_KEY: "test-key",
          ROBLOX_UNIVERSE_ID: "42",
          SITE_ORIGIN: "https://site.test",
          GITHUB_REPO: "tokio-app/test",
          GITHUB_APP_ID: "7",
          GITHUB_INSTALLATION_ID: "8",
          TURNSTILE_SECRET: "test-secret",
          FILES_REPO: "tokio-app/files",
          FILES_TOKEN: "files-only",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"] },
});

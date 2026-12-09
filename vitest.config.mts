import path from "node:path";
import { defineConfig } from "vitest/config";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgres://delivery:delivery@localhost:5440/delivery_test";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: {
      DATABASE_URL: TEST_DB,
      REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6390/1",
      // Keep the semantics, shrink the waits: tests are about correctness, not latency.
      STORAGE_READ_DELAY_MS: "2",
      STORAGE_WRITE_DELAY_MS: "3",
      PAYMENT_LATENCY_MS: "40",
      PAYMENT_FAIL_RATE: "0",
      WORKERS_ENABLED: "false",
      LOG_SILENT: "true",
      INSTANCE_ID: "test",
      UPLOAD_DIR: "./data/test-uploads",
    },
  },
});

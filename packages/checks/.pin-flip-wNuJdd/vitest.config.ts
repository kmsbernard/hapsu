import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { include: ["flip.test.ts"], watch: false, fileParallelism: false },
});

import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/durable.ts", "src/contracts.ts", "src/strategies.ts", "src/schema-validator.ts", "src/file-lock.ts"],
  format: ["esm"],
  minify: true,
  dts: true,
  sourcemap: true,
  clean: true,
  target: "node24",
});

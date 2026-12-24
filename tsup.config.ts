import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "worker/index": "src/worker/index.ts",
    "rest/index": "src/rest/index.ts",
  },
  format: ["cjs", "esm"],
  // The declaration build of tsup sets `baseUrl`, which TypeScript 6 calls
  // deprecated
  dts: { compilerOptions: { ignoreDeprecations: "6.0" } },
  clean: true,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  minify: false, // Keep readable for debugging
  target: "node18",
  outDir: "dist",
  // External modules - not bundled
  external: ["ws", "eventsource", "@grpc/grpc-js", "@grpc/proto-loader"],
});

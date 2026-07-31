import { defineConfig } from "tsdown";

/** Two entries, one shared chunk. `index` and `lowlevel` sit on the same internal graph, so
 * splitting is what keeps the shared parser/object-model code from being emitted twice.
 *
 * ESM only, on purpose: the package is `type: module`, nothing in the graph touches `node:`, and
 * the whole point is one build that runs everywhere. Adding CJS would mean a second artifact to
 * keep in sync for consumers who cannot `import` in 2026. */
export default defineConfig({
  entry: ["src/index.ts", "src/low-level.ts"],
  format: ["esm"],
  platform: "neutral",
  target: "es2022",
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  publint: true,
  // ESM-only is the design, so CJS resolution failures are not defects to chase. Everything a
  // modern consumer can actually hit fails the build rather than printing a warning nobody reads.
  attw: { profile: "esm-only", level: "error" },
});

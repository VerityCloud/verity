import { defineConfig } from "vite";
import path from "path";
import pkg from "./package.json" assert { type: "json" };
import glob from "fast-glob";
import { execFileSync } from "node:child_process";

let verityCommit: string | undefined;
try { verityCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); }
catch { /* Source may be built from an archive without Git metadata. */ }

const entries = Object.fromEntries(
  glob.sync("src/**/*.ts").map(file => [
    file.replace(/^src\//, "").replace(/\.ts$/, ""),
    path.resolve(__dirname, file)
  ])
);

export default defineConfig({
  define: {
    __VERITY_BUILD_INFO__: JSON.stringify({
      appName: pkg.name,
      appVersion: pkg.version,
      appCommit: verityCommit,
    }),
  },
  build: {
    ssr: true, // build for NodeJS
    lib: {
      entry: entries,
      formats: ["es"],
      fileName: () => "verity.js",
    },
    rollupOptions: {
      output: {
        preserveModules: true,
        preserveModulesRoot: "src",
      },
      external: [
        // Node built-ins
        "fs",
        "fs/promises",
        "path",
        "crypto",
        "https",
        "url",
        "events",
        "stream",
        "buffer",
        "process",

        // Excluide all dependencies from package.json...
        ...Object.keys(pkg.dependencies)
      ],
    },
    sourcemap: true,
  },
});

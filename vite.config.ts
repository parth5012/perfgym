import { defineConfig, type Plugin } from "vitest/config";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";

const pkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
};

const externalPackages = [
  ...builtinModules,
  ...builtinModules.map((mod) => `node:${mod}`),
  ...Object.keys(pkg.dependencies ?? {}),
  "playwright",
];

function copyLinterDefaultsPlugin(): Plugin {
  return {
    name: "perfgym-copy-linter-defaults",
    writeBundle() {
      const srcDefaults = resolve(__dirname, "packages/linter/src/defaults");
      const distDefaults = resolve(__dirname, "dist/defaults");
      if (!existsSync(srcDefaults)) {
        this.error(`Missing linter defaults directory: ${srcDefaults}`);
      }
      cpSync(srcDefaults, distDefaults, { recursive: true });
    },
  };
}

/**
 * `perfgym init --stack ...` reads its pack/gate templates at runtime, so the
 * single source of truth (`packages/lint-packs/`) must ride along in `dist/`.
 */
function copyLintPacksPlugin(): Plugin {
  return {
    name: "perfgym-copy-lint-packs",
    writeBundle() {
      const srcPacks = resolve(__dirname, "packages/lint-packs");
      const distPacks = resolve(__dirname, "dist/lint-packs");
      if (!existsSync(srcPacks)) {
        this.error(`Missing lint packs directory: ${srcPacks}`);
      }
      cpSync(srcPacks, distPacks, { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [copyLinterDefaultsPlugin(), copyLintPacksPlugin()],
  resolve: {
    alias: {
      "@perfgym/core/bench": resolve(__dirname, "packages/core/src/bench/blackhole.ts"),
      "@perfgym/core": resolve(__dirname, "packages/core/src/index.ts"),
      "@perfgym/cli": resolve(__dirname, "packages/cli/src/index.ts"),
      "@perfgym/linter": resolve(__dirname, "packages/linter/src/index.ts"),
      "@perfgym/adapter-web": resolve(__dirname, "packages/adapters/web/src/index.ts"),
      "@perfgym/adapter-observability": resolve(__dirname, "packages/adapters/observability/src/index.ts"),
      "@perfgym/adapter-mobile": resolve(__dirname, "packages/adapters/mobile/src/index.ts"),
      "@perfgym/adapter-desktop": resolve(__dirname, "packages/adapters/desktop/src/index.ts"),
      "@perfgym/mcp-server": resolve(__dirname, "packages/mcp-server/src/index.ts"),
    },
  },
  test: {
    testTimeout: 20000,
    // Scratch space (.tmp/) holds demo sandbox repos and agent artifacts —
    // never let its fixture files be collected as real tests.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.tmp/**",
      "**/examples/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
    ],
  },
  build: {
    target: "node20",
    ssr: true,
    lib: {
      entry: {
        cli: resolve(__dirname, "packages/cli/src/index.ts"),
        core: resolve(__dirname, "packages/core/src/index.ts"),
        bench: resolve(__dirname, "packages/core/src/bench/blackhole.ts"),
        linter: resolve(__dirname, "packages/linter/src/index.ts"),
        "adapter-web": resolve(__dirname, "packages/adapters/web/src/index.ts"),
        "mcp-server": resolve(__dirname, "packages/mcp-server/src/index.ts"),
      },
      formats: ["es"],
    },
    rollupOptions: {
      external: externalPackages,
    },
  },
});

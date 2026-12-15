import { existsSync, watch } from "node:fs";
import { loadConfig } from "../engine.js";
import { ConfigError, matchesGlob } from "../../../core/src/index.js";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

export interface WatchOptions {
  onEvent?: (msg: string) => void;
}

export function runWatchCommand(options: WatchOptions = {}): { stop: () => void } {
  const log = options.onEvent ?? ((m: string) => console.log(m));
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError && err.reason !== "missing") {
      throw err;
    }
    log(`watch: ${(err as Error).message}`);
    return { stop: () => {} };
  }
  const files = config.target.files;
  const watchers: ReturnType<typeof watch>[] = [];
  let running = false;
  let pending = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const runInvariants = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      await execAsync(config.invariants.command, { timeout: config.invariants.timeoutMs ?? 10000, maxBuffer: 1024 * 1024 });
      log("invariants: pass");
    } catch (err: any) {
      log(`invariants: fail\n${err?.stderr ?? err?.message ?? ""}`);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        void runInvariants();
      }
    }
  };

  const roots = new Set(files.map((f: string) => (f.includes("/") ? f.split("/")[0] : ".")));
  try {
    for (const root of roots) {
      if (!existsSync(root)) {
        throw new Error(`ENOENT: watch root does not exist: ${root}`);
      }
      const w = watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = filename.toString().replace(/\\/g, "/");
        const fullPath = root === "." ? rel : `${root}/${rel}`;
        if (!files.some((f: string) => matchesGlob(f, fullPath))) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => void runInvariants(), 200);
      });
      watchers.push(w);
    }
  } catch (err) {
    for (const w of watchers) {
      w.close();
    }
    throw err;
  }
  return { stop: () => { if (debounceTimer) clearTimeout(debounceTimer); watchers.forEach((w) => w.close()); } };
}
/**
 * ============================================================================
 * CommandExecutor Seam
 * ============================================================================
 *
 * Single abstraction point for external command execution across PerfGym.
 * Constrains what commands may do with backend-specific capability policies.
 */

export interface CommandCapabilities {
  readPaths?: string[];
  writePaths?: string[];
  needsNetwork?: boolean;
  needsChildProcess?: boolean;
  network?: boolean;
  allowSubprocesses?: boolean;
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly capabilities?: CommandCapabilities;
  readonly throwOnRefusal?: boolean;
  readonly stdin?: string;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  blocked: boolean; // the backend denied or killed the command
  /** The capture hit the per-stream size cap; output after the cut is missing. */
  truncated?: boolean;
  backend: string;
}

export interface CommandExecutor {
  readonly backend: string; // "plain" | "node-permission" | "mxc" | "bwrap"
  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  canGrant?(
    capabilities?: CommandCapabilities,
    options?: { cwd?: string }
  ): { granted: boolean; reason?: string };
}

/**
 * Map 15: run a command through the executor seam and fail loudly on a
 * sandbox block or a non-zero exit. Adapters use this instead of spawning
 * `child_process` directly, so every external command goes through one
 * capability-checked path.
 */
export async function execOrThrow(
  executor: CommandExecutor,
  command: string,
  options?: ExecOptions
): Promise<ExecResult> {
  const result = await executor.exec(command, options);
  if (result.blocked) {
    throw new Error(`Command blocked by sandbox backend '${result.backend}': ${command}`);
  }
  if (result.timedOut) {
    throw new Error(`Command timed out: ${command}`);
  }
  if (result.truncated) {
    throw new Error(`Command output was truncated at the capture cap; refusing to treat it as complete: ${command}`);
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim().slice(0, 500);
    throw new Error(`Command failed (exit ${result.code}): ${command}${detail ? `\n${detail}` : ""}`);
  }
  return result;
}

export * from "./plain.js";
export * from "./node-permission.js";
export * from "./mxc.js";
export * from "./bwrap.js";
export * from "./resolve.js";

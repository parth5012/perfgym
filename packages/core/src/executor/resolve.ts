import type { CommandCapabilities, CommandExecutor } from "./index.js";
import { PlainExecutor } from "./plain.js";
import { NodePermissionExecutor, probeNodePermission } from "./node-permission.js";
import { MxcExecutor, probeMxc as probeMxcBackend } from "./mxc.js";
import { BwrapExecutor, probeBwrap as probeBwrapBackend } from "./bwrap.js";

export type CommandBackendName =
  | "auto"
  | "node-permission"
  | "mxc"
  | "bwrap"
  | "none"
  | "plain";

export interface ProbeFunctions {
  probeMxc?: () => boolean;
  probeBwrap?: () => boolean;
  probeNodePermission?: () => boolean;
}

export function defaultProbeMxc(): boolean {
  return probeMxcBackend();
}

export function defaultProbeBwrap(): boolean {
  return probeBwrapBackend();
}

export interface ResolveExecutorOptions {
  readonly backend?: CommandBackendName;
  readonly probes?: ProbeFunctions;
  readonly allowedCapabilities?: CommandCapabilities;
  readonly factories?: {
    readonly createMxc?: () => CommandExecutor;
    readonly createBwrap?: () => CommandExecutor;
    readonly createNodePermission?: () => CommandExecutor;
    readonly createPlain?: () => CommandExecutor;
  };
}

let cachedMxcAvailable: boolean | undefined;
let cachedBwrapAvailable: boolean | undefined;
let cachedNodePermissionAvailable: boolean | undefined;

function memoProbeMxc(): boolean {
  if (cachedMxcAvailable === undefined) {
    cachedMxcAvailable = defaultProbeMxc();
  }
  return cachedMxcAvailable;
}

function memoProbeBwrap(): boolean {
  if (cachedBwrapAvailable === undefined) {
    cachedBwrapAvailable = defaultProbeBwrap();
  }
  return cachedBwrapAvailable;
}

function memoProbeNodePermission(): boolean {
  if (cachedNodePermissionAvailable === undefined) {
    cachedNodePermissionAvailable = probeNodePermission();
  }
  return cachedNodePermissionAvailable;
}

export function resolveCommandExecutor(options?: ResolveExecutorOptions): CommandExecutor {
  const requestedBackend = options?.backend ?? "auto";
  const probes = options?.probes;
  const allowed = options?.allowedCapabilities;
  const factories = options?.factories;

  // Memoize only default capability probes; explicit `probes` overrides stay
  // uncached so tests and callers can inject varying probe results.
  const probeMxc = probes?.probeMxc ?? memoProbeMxc;
  const probeBwrap = probes?.probeBwrap ?? memoProbeBwrap;
  const probeNode = probes?.probeNodePermission ?? memoProbeNodePermission;

  const makePlain = () => factories?.createPlain?.() ?? new PlainExecutor({ allowedCapabilities: allowed });
  const makeNodePerm = () => factories?.createNodePermission?.() ?? new NodePermissionExecutor({ allowedCapabilities: allowed });
  const makeMxc = () => factories?.createMxc?.() ?? new MxcExecutor({ allowedCapabilities: allowed });
  const makeBwrap = () => factories?.createBwrap?.() ?? new BwrapExecutor({ allowedCapabilities: allowed });

  if (requestedBackend === "none" || requestedBackend === "plain") {
    console.warn(
      `[perfgym] Sandbox backend '${requestedBackend}' disables command confinement; running unconfined via PlainExecutor.`,
    );
    return makePlain();
  }

  if (requestedBackend === "mxc") {
    if (probeMxc()) {
      return makeMxc();
    }
    console.warn(
      "[perfgym] Requested sandbox backend 'mxc' is unavailable; falling back to unconfined PlainExecutor.",
    );
    return makePlain();
  }

  if (requestedBackend === "bwrap") {
    if (probeBwrap()) {
      return makeBwrap();
    }
    console.warn(
      "[perfgym] Requested sandbox backend 'bwrap' is unavailable; falling back to unconfined PlainExecutor.",
    );
    return makePlain();
  }

  if (requestedBackend === "node-permission") {
    if (probeNode()) {
      return makeNodePerm();
    }
    console.warn(
      "[perfgym] Requested sandbox backend 'node-permission' is unavailable; falling back to unconfined PlainExecutor.",
    );
    return makePlain();
  }

  // "auto" resolution order: mxc -> bwrap -> node-permission -> plain
  if (probeMxc()) {
    return makeMxc();
  }

  if (probeBwrap()) {
    return makeBwrap();
  }

  if (probeNode()) {
    return makeNodePerm();
  }

  return makePlain();
}

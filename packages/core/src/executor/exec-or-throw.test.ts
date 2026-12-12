import { describe, it, expect } from "vitest";
import { execOrThrow } from "./index.js";
import type { CommandExecutor, ExecResult } from "./index.js";

function fakeExecutor(result: Partial<ExecResult>): CommandExecutor {
  return {
    backend: "plain",
    async exec() {
      return {
        code: 0,
        stdout: "",
        stderr: "",
        durationMs: 0,
        timedOut: false,
        blocked: false,
        backend: "plain",
        ...result,
      };
    },
  };
}

describe("execOrThrow", () => {
  it("returns the result on success", async () => {
    const res = await execOrThrow(fakeExecutor({ stdout: "ok" }), "true");
    expect(res.stdout).toBe("ok");
  });

  it("throws on a non-zero exit and includes stderr", async () => {
    await expect(execOrThrow(fakeExecutor({ code: 2, stderr: "boom" }), "false")).rejects.toThrow(/boom/);
  });

  it("throws when the sandbox blocked the command", async () => {
    await expect(execOrThrow(fakeExecutor({ blocked: true }), "curl")).rejects.toThrow(/blocked/);
  });

  it("throws when the output was truncated", async () => {
    await expect(execOrThrow(fakeExecutor({ truncated: true }), "big-output")).rejects.toThrow(/truncated/);
  });

  it("throws a timeout-specific error", async () => {
    await expect(execOrThrow(fakeExecutor({ timedOut: true, code: null }), "slow")).rejects.toThrow(/timed out/);
  });
});

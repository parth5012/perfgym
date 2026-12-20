import { describe, expect, it, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  evaluateWhenType,
  formatWhenTypePredicate,
  parseWhenTypePredicate,
} from "../src/when-type.js";

describe("whenType predicate parsing", () => {
  it("parses the two supported forms", () => {
    expect(parseWhenTypePredicate("returns Promise")).toEqual({
      check: "returns",
      typeName: "Promise",
    });
    expect(parseWhenTypePredicate("is Date")).toEqual({ check: "is", typeName: "Date" });
    expect(formatWhenTypePredicate({ check: "returns", typeName: "Promise<string>" })).toBe(
      "returns Promise<string>",
    );
  });

  it("rejects an unknown check with the grammar in the message", () => {
    expect(() => parseWhenTypePredicate("matches Promise")).toThrowError(
      /expected "returns <Type>" or "is <Type>"/,
    );
    expect(() => parseWhenTypePredicate("returns")).toThrowError(/Invalid whenType/);
  });
});

describe("evaluateWhenType (TypeScript checker)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "perfgym-when-type-"));
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["src/**/*.ts"] }),
      "utf8",
    );
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src", "index.ts"),
      [
        "interface User { id: string }",
        "export async function loadUser(id: string): Promise<User> {",
        "  return { id };",
        "}",
        "export function countUsers(): number {",
        "  return 1;",
        "}",
        "export const loaded = loadUser('1');",
        "export const counted = countUsers();",
        "export const stamp = new Date();",
        "export const promises: Promise<number>[] = [];",
      ].join("\n") + "\n",
      "utf8",
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const candidateAt = (
    file: string,
    line: number,
    column: number,
    endColumn: number,
  ): { file: string; line: number; column: number; endLine: number; endColumn: number } => ({
    file,
    line,
    column,
    endLine: line,
    endColumn,
  });

  it("matches a call whose return type is Promise<T>", async () => {
    // line 7 (0-based): "export const loaded = loadUser('1');" -> loadUser call at col 22
    const result = await evaluateWhenType({
      root,
      predicate: "returns Promise",
      candidates: [candidateAt("src/index.ts", 7, 22, 35)],
    });
    expect(result.errors).toEqual([]);
    expect(result.checked).toBe(1);
    expect(result.matched).toBe(1);
    expect(result.passed).toEqual([true]);
    expect(result.costMs).toBeGreaterThan(0);
  });

  it("rejects a call whose return type is not the wanted type", async () => {
    // line 8: "export const counted = countUsers();" -> countUsers call at col 23
    const result = await evaluateWhenType({
      root,
      predicate: "returns Promise",
      candidates: [candidateAt("src/index.ts", 8, 23, 35)],
    });
    expect(result.matched).toBe(0);
    expect(result.passed).toEqual([false]);
  });

  it("matches the expression type with 'is'", async () => {
    // line 9: "export const stamp = new Date();" -> new Date() at col 21
    const result = await evaluateWhenType({
      root,
      predicate: "is Date",
      candidates: [candidateAt("src/index.ts", 9, 21, 31)],
    });
    expect(result.matched).toBe(1);
    expect(result.passed).toEqual([true]);
  });

  it("does not treat an array of a generic as the generic itself", async () => {
    // line 10: "export const promises: Promise<number>[] = [];" -> `promises` at col 13
    const notPromise = await evaluateWhenType({
      root,
      predicate: "is Promise",
      candidates: [candidateAt("src/index.ts", 10, 13, 21)],
    });
    expect(notPromise.matched).toBe(0);
    expect(notPromise.passed).toEqual([false]);

    const isArray = await evaluateWhenType({
      root,
      predicate: "is Array",
      candidates: [candidateAt("src/index.ts", 10, 13, 21)],
    });
    expect(isArray.matched).toBe(1);
    expect(isArray.passed).toEqual([true]);
  });

  it("reports no work for an empty candidate list without loading TypeScript", async () => {
    const result = await evaluateWhenType({
      root,
      predicate: "returns Promise",
      candidates: [],
    });
    expect(result.checked).toBe(0);
    expect(result.matched).toBe(0);
    expect(result.errors).toEqual([]);
  });
});

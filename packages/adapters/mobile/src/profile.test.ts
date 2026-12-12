import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectMobileProfile } from "./profile.js";
import { parseLayoutTime } from "./collectors/index.js";

describe("detectMobileProfile", () => {
  it("exposes the Gradle invariant and the three metric commands", () => {
    const root = mkdtempSync(join(tmpdir(), "mobile-"));
    try {
      writeFileSync(join(root, "build.gradle.kts"), "");
      const profile = detectMobileProfile(root);
      expect(profile.name).toBe("android-mobile");
      expect(profile.defaultInvariantCommand).toBe("./gradlew test");
      const names = profile.defaultMetricCommands.map((m) => m.name);
      expect(names).toContain("recomposition_count");
      expect(names).toContain("layout_time_ms");
      expect(names).toContain("dex_size_bytes");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("layout time parser", () => {
  it("parses the explicit metric and a generic ms line", () => {
    expect(parseLayoutTime("layout_time_ms: 12.5")).toBe(12.5);
    expect(parseLayoutTime("Layout took 8 ms")).toBe(8);
    expect(parseLayoutTime("nothing here")).toBe(0);
    expect(parseLayoutTime("layout unavailable\nbenchmark took 250 ms")).toBe(0);
  });
});

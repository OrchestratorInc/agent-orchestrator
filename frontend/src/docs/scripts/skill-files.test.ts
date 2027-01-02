// @vitest-environment node
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { publishSkill, withoutTestSuite } from "./skill-files.mjs";

it("keeps the text for an app without Test suite", () => {
  const mark = (name: string) => `<!-- test suite: ${name} -->\n`;
  expect(withoutTestSuite(`a\n${mark("on")}new\n\n${mark("off")}old\n${mark("end")}b\n${mark("on")}new\n${mark("end")}c\n${mark("off")}old\n${mark("end")}`)).toBe("a\nold\nb\nc\nold\n");
});

it("publishes the guide without the Test suite preview", () => {
  const to = mkdtempSync(join(tmpdir(), "using-ao-"));
  try {
    publishSkill(undefined, to);
    const text = readdirSync(to, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".md")).map((file) => readFileSync(join(to, file), "utf8")).join("\n");
    expect(text).toContain("ao remote on");
    expect(text).not.toMatch(/test suite:|ao verify|verify\.md|ao remote setup|ao config|preview forward/);
    expect(existsSync(join(to, "commands", "verify.md"))).toBe(false);
  } finally {
    rmSync(to, { recursive: true, force: true });
  }
});

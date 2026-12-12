import { describe, expect, it } from "vitest";
import { harnessSignedIn } from "./harness-sign-in";

describe("harnessSignedIn", () => {
	it("counts a verified credential for any harness", () => {
		expect(harnessSignedIn("codex", "login", "authorized")).toBe(true);
	});

	it("counts stored credentials after a setup plan (Gemini, Hermes)", () => {
		// Their probes can only ever report "configured".
		expect(harnessSignedIn("gemini", "setup", "configured")).toBe(true);
		expect(harnessSignedIn("hermes", "setup", "configured")).toBe(true);
	});

	it("counts stored credentials for harnesses whose token AO can't verify", () => {
		expect(harnessSignedIn("copilot", "login", "configured")).toBe(true);
		expect(harnessSignedIn("claude-code", "login", "configured")).toBe(true);
		expect(harnessSignedIn("minimax-code", "login", "configured")).toBe(true);
	});

	it("does not count stored credentials for a login harness AO can verify", () => {
		expect(harnessSignedIn("codex", "login", "configured")).toBe(false);
		expect(harnessSignedIn("codex", undefined, "configured")).toBe(false);
	});

	it("never counts signed out or unknown", () => {
		expect(harnessSignedIn("gemini", "setup", "unauthorized")).toBe(false);
		expect(harnessSignedIn("copilot", "login", "unknown")).toBe(false);
		expect(harnessSignedIn("gemini", "setup", undefined)).toBe(false);
	});
});

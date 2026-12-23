import { describe, expect, it } from "vitest";
import { resumeAgentError } from "./useCanResumeAgent";
import { resumeCanReplace } from "./useSessionReplacement";

describe("resumeCanReplace", () => {
	it("offers a new session when the old process is owned and no stop can help", () => {
		const owned = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_owned", canStopHost: false } };
		expect(resumeCanReplace(owned)).toBe(true);
		expect(resumeCanReplace(resumeAgentError(owned, 409))).toBe(true);
	});

	it("does not offer it while a stop choice can fix the resume", () => {
		const unreachable = { code: "CHAT_RECOVERY_INCONCLUSIVE", message: "raw", details: { reason: "host_unreachable", canStopHost: true, hostPid: 7 } };
		expect(resumeCanReplace(unreachable)).toBe(false);
		expect(resumeCanReplace(resumeAgentError(unreachable, 409))).toBe(false);
	});

	it("offers it for failures that a retry cannot fix", () => {
		for (const code of ["CHAT_RESUME_FAILED", "CHAT_DRIVER_UNAVAILABLE", "CHAT_DRIVER_INCOMPATIBLE", "CHAT_HOST_STOP_FAILED"]) {
			expect(resumeCanReplace({ code, message: "raw" })).toBe(true);
		}
	});

	it("does not offer it for sign-in, open-elsewhere or unknown failures", () => {
		for (const code of ["CHAT_AUTH_REQUIRED", "AGENT_AUTH_REQUIRED", "SESSION_OPEN_ELSEWHERE", "AGENT_RESUME_IN_PROGRESS", "AGENT_NOT_EXITED", "OTHER"]) {
			expect(resumeCanReplace({ code, message: "raw" })).toBe(false);
		}
		expect(resumeCanReplace(null)).toBe(false);
		expect(resumeCanReplace(new Error("network"))).toBe(false);
	});
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import { CloudCpAuthError, CloudCpError, statusOnlyCloudCpMessage } from "./cloud-cp/errors";
import { describeCloudError } from "./cloud-error-copy";

const t = appI18n.t;

describe("describeCloudError", () => {
	it("keeps an app error's own message and offers no Cloud detail", () => {
		expect(describeCloudError(new Error("send failed"), t, "fallback")).toEqual({ summary: "send failed", retryable: false });
		expect(describeCloudError("nope", t, "fallback")).toEqual({ summary: "fallback", retryable: false });
	});

	it.each([
		[new CloudCpAuthError("token rejected", { status: 401 }), "Your Cloud session expired. Sign in again, then retry.", false],
		[new CloudCpError("fetch failed", { status: 0 }), "Couldn't reach AO Cloud. Check your connection, then retry.", true],
		[new CloudCpError("Only the session's owner can stop it.", { status: 403 }), "Only the session's owner can stop it.", false],
		[new CloudCpError(statusOnlyCloudCpMessage(403), { status: 403 }), "You don't have access to this in AO Cloud. Ask a workspace admin for access.", false],
		[new CloudCpError("missing", { status: 404, code: "not_found" }), "AO Cloud no longer has this. Refresh, then retry.", true],
		[new CloudCpError("stale", { status: 409, code: "WORKSPACE_FILE_STALE" }), "This changed in AO Cloud since you opened it. Reload it, then retry.", true],
		[new CloudCpError("The turn is already finished.", { status: 409, code: "TURN_FINISHED" }), "This turn has already ended.", false],
		[new CloudCpError("name is required", { status: 422, code: "validation_error" }), "name is required", false],
		[new CloudCpError("slow down", { status: 429 }), "slow down", true],
		[new CloudCpError("boom", { status: 502 }), "AO Cloud ran into a problem. Retry in a moment.", true],
		[new CloudCpError("teapot", { status: 418 }), "teapot", true],
	])("explains %s", (error, summary, retryable) => {
		expect(describeCloudError(error, t, "fallback")).toMatchObject({ summary, retryable });
	});

	it.each(["WORKER_SLOTS_FULL", "ORCHESTRATOR_SLOTS_FULL", "SESSION_LIMIT_REACHED", "NO_RESETS_LEFT", "WEEKLY_LIMIT_REACHED", "WINDOW_LIMIT_REACHED"])("keeps the plan reason for %s", (code) => {
		const status = code.includes("LIMIT_REACHED") && code !== "SESSION_LIMIT_REACHED" ? 429 : 409;
		expect(describeCloudError(new CloudCpError("Your plan's limit is reached.", { status, code }), t, "fallback")).toMatchObject({ summary: "Your plan's limit is reached.", retryable: false });
		expect(describeCloudError(new CloudCpError("", { status, code }), t, "fallback").summary).toBe("Plan limit reached");
	});

	it.each(["WORKER_STARTING", "WORKER_UNAVAILABLE", "INTERFACE_TRANSITION_IN_PROGRESS"])("keeps the server reason for %s before status copy", (code) => {
		expect(describeCloudError(new CloudCpError("The session is still starting. Try again shortly.", { status: 409, code }), t, "fallback").summary).toBe("The session is still starting. Try again shortly.");
	});

	it.each([409, 422, 429])("keeps an unknown code's message for %s", (status) => {
		expect(describeCloudError(new CloudCpError("The action is not available yet.", { status, code: "NEW_CODE" }), t, "fallback").summary).toBe("The action is not available yet.");
	});

	it.each([[409, "This changed in AO Cloud since you opened it. Reload it, then retry."], [429, "AO Cloud is busy. Wait a moment, then retry."], [422, "fallback"]])("uses fallback copy for an empty %s message", (status, summary) => {
		expect(describeCloudError(new CloudCpError(" ", { status: status as number }), t, "fallback").summary).toBe(summary);
	});

	it("keeps the raw message, code, status and request id as the detail", () => {
		const copy = describeCloudError(new CloudCpError("upstream timeout", { status: 503, code: "worker_unavailable", requestId: "req-1" }), t, "fallback");
		expect(copy.detail).toBe("upstream timeout\ncode: worker_unavailable\nstatus: 503\nrequest: req-1");
	});

	it.each([[409, "This changed in AO Cloud since you opened it. Reload it, then retry."], [429, "AO Cloud is busy. Wait a moment, then retry."], [404, "AO Cloud no longer has this. Refresh, then retry."]])("treats the client's status-only text as no message for %s", (status, summary) => {
		expect(describeCloudError(new CloudCpError(statusOnlyCloudCpMessage(status), { status }), t, "fallback").summary).toBe(summary);
		expect(describeCloudError(new CloudCpError(statusOnlyCloudCpMessage(status), { status, code: "WEEKLY_LIMIT_REACHED" }), t, "fallback").summary).toBe("Plan limit reached");
	});
});

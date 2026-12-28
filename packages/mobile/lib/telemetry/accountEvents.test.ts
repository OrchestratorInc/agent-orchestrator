import { expect, it } from "vitest";
import { accountTelemetry } from "./accountEvents";
import { MOBILE_ALLOWLIST, MOBILE_EVENTS } from "./events";

it.each([
	[{ type: "signed-out", reason: "expired" } as const, MOBILE_EVENTS.accountSignedOut, { reason: "expired" }],
	[{ type: "signed-out", reason: "user" } as const, MOBILE_EVENTS.accountSignedOut, { reason: "user" }],
	[{ type: "sign-in", result: "succeeded" } as const, MOBILE_EVENTS.signInResult, { result: "succeeded" }],
	[{ type: "sign-in", result: "timed-out" } as const, MOBILE_EVENTS.signInResult, { result: "timed_out" }],
])("reports %o within the allowlist", (event, name, properties) => {
	const reported = accountTelemetry(event);
	expect(reported).toEqual({ name, properties });
	const rules = MOBILE_ALLOWLIST[name]!;
	for (const [key, value] of Object.entries(reported.properties)) expect((rules[key] as { oneOf: string[] }).oneOf).toContain(value);
});

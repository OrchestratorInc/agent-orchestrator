import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CloudCpAgentAccount, CloudCpAgentAccountLimits } from "../../lib/cloud-cp";
import { formatResetTime } from "../../lib/usage-limits";
import { cloudReadingTimes, CloudUsageLimits } from "./CloudUsageLimits";

const now = new Date("2026-11-30T12:00:00Z");

function account(overrides: Partial<CloudCpAgentAccount>): CloudCpAgentAccount {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		agent: "claude-code",
		name: "",
		credentialType: "oauth_token",
		isDefault: true,
		validationState: "valid",
		createdAt: "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-01T00:00:00Z",
		...overrides,
	};
}

function reading(overrides: Partial<CloudCpAgentAccountLimits>): CloudCpAgentAccountLimits {
	return {
		accountId: "11111111-1111-4111-8111-111111111111",
		agent: "claude-code",
		status: "allowed",
		windows: [],
		source: "response_headers",
		observedAt: "2026-11-30T11:55:00Z",
		...overrides,
	};
}

const resets = (iso: string) => `Resets ${formatResetTime(iso, now, "en")}`;

describe("CloudUsageLimits", () => {
	it("shows a measured Codex zero without a duration or reset", () => {
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ agent: "codex", credentialType: "auth_json" })]}
			limits={[reading({ agent: "codex", source: "usage_endpoint", windows: [{ id: "codex:Limit", label: "Limit", usedPercent: 0 }] })]}
		/>);
		expect(screen.getByRole("progressbar", { name: "Limit: 0% used" })).toHaveAttribute("aria-valuenow", "0");
		expect(screen.getByText("Reset time unknown")).toBeInTheDocument();
	});

	it("excludes a replaced Claude login from the displayed age and refresh snapshot but keeps renewed Codex observations", () => {
		const validatedAt = "2026-11-30T11:58:00Z";
		const claude = account({ validatedAt });
		const codex = account({ id: "codex", agent: "codex", credentialType: "auth_json", validatedAt });
		const old = reading({ windows: [{ id: "week", label: "Weekly", usedPercent: 89 }] });
		const renewed = reading({ agent: "codex", accountId: codex.id, windows: [{ id: "week", label: "Weekly", usedPercent: 0 }] });
		expect(cloudReadingTimes([claude, codex], [old, renewed])).toEqual(new Map([[claude.id, undefined], [codex.id, renewed.observedAt]]));
		expect(cloudReadingTimes([claude], [{ ...old, observedAt: validatedAt }]).get(claude.id)).toBe(validatedAt);
		render(<CloudUsageLimits now={now} accounts={[claude]} limits={[old]} />);
		expect(screen.getByText("No usage reported yet.")).toBeInTheDocument();
		expect(screen.queryByText(/5 minutes ago/)).toBeNull();
		expect(screen.queryByRole("progressbar")).toBeNull();
	});

	it("shows each Claude and Codex account's windows with how much is used and when they reset", () => {
		const codexId = "22222222-2222-4222-8222-222222222222";
		render(<CloudUsageLimits
			now={now}
			accounts={[
				account({ email: "claude@example.com", plan: "max" }),
				account({ id: codexId, agent: "codex", credentialType: "auth_json", email: "codex@example.com", isDefault: false }),
			]}
			limits={[
				reading({ windows: [
					{ id: "five_hour", label: "Session (5h)", usedPercent: 42, durationMinutes: 300, resetsAt: "2026-11-30T15:10:00Z" },
					{ id: "seven_day", label: "Weekly", usedPercent: 18, durationMinutes: 10080, resetsAt: "2026-12-03T09:00:00Z" },
				] }),
				reading({ accountId: codexId, agent: "codex", source: "usage_endpoint", observedAt: "2026-11-30T11:59:00Z", windows: [
					{ id: "codex:Session (5h)", label: "Session (5h)", usedPercent: 91, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" },
				] }),
			]}
		/>);

		expect(screen.getByRole("heading", { name: "Cloud accounts" })).toBeInTheDocument();
		// Codex first, as the local Limits view orders them.
		expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Codex", "Claude Code"]);
		expect(screen.getByText("claude@example.com")).toBeInTheDocument();
		expect(screen.getByText(/^Max plan · Default for new tasks · Last account report/)).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "5-hour: 42% used" })).toHaveAttribute("aria-valuenow", "42");
		expect(screen.getByRole("progressbar", { name: "Weekly: 18% used" })).toHaveAttribute("aria-valuenow", "18");
		expect(screen.getByText(resets("2026-11-30T15:10:00Z"))).toBeInTheDocument();
		expect(screen.getByText(resets("2026-12-03T09:00:00Z"))).toBeInTheDocument();
		const codexBar = screen.getByRole("progressbar", { name: "5-hour: 91% used" });
		expect(codexBar.firstElementChild).toHaveClass("bg-warning");
	});

	it("shows an agy Google login's per-model quota after Claude", () => {
		const agyId = "55555555-5555-4555-8555-555555555555";
		render(<CloudUsageLimits
			now={now}
			accounts={[
				account({ email: "claude@example.com" }),
				account({ id: agyId, agent: "agy", credentialType: "google_oauth", email: "agy@example.com", plan: "Google AI Pro", isDefault: false }),
			]}
			limits={[
				reading({ accountId: agyId, agent: "agy", source: "usage_endpoint", windows: [
					{ id: "agy:gemini-4-hydrogen", label: "Gemini 4 Hydrogen", usedPercent: 25, resetsAt: "2026-11-30T18:00:00Z" },
					// Two models on a five-hour window keep their own names.
					{ id: "agy:gemini-4-neon", label: "Gemini 4 Neon", usedPercent: 40, durationMinutes: 300, resetsAt: "2026-11-30T18:00:00Z" },
					{ id: "agy:gemini-4-argon", label: "Gemini 4 Argon", usedPercent: 60, durationMinutes: 300, resetsAt: "2026-11-30T18:00:00Z" },
				] }),
			]}
		/>);

		expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Claude Code", "AGY"]);
		expect(screen.getByText("agy@example.com")).toBeInTheDocument();
		expect(screen.getByText(/^Google AI Pro plan · Last account report/)).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: /Gemini 4 Hydrogen: 25% used/ })).toHaveAttribute("aria-valuenow", "25");
		expect(screen.getByRole("progressbar", { name: /Gemini 4 Neon: 40% used/ })).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: /Gemini 4 Argon: 60% used/ })).toBeInTheDocument();
	});

	it("shows the limits of a Grok login made in a session, and none for a Grok key", () => {
		const grokId = "66666666-6666-4666-8666-666666666666";
		render(<CloudUsageLimits
			now={now}
			accounts={[
				account({ id: grokId, agent: "grok" as never, credentialType: "vm_login" as never, email: "grok@example.com", plan: "SuperGrok" }),
				account({ id: "77777777-7777-4777-8777-777777777777", agent: "grok" as never, credentialType: "api_key", email: "key@example.com", isDefault: false }),
			]}
			limits={[reading({ accountId: grokId, agent: "grok" as never, windows: [
				{ id: "grok:weekly", label: "Weekly", usedPercent: 42.5, durationMinutes: 10080, resetsAt: "2026-12-03T09:00:00Z" },
			] })]}
		/>);
		expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Grok");
		expect(screen.getByText("grok@example.com")).toBeInTheDocument();
		expect(screen.queryByText("key@example.com")).not.toBeInTheDocument();
		expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "43");
		expect(screen.getByText(/^SuperGrok plan/)).toBeInTheDocument();
	});

	it("says when an account has no reading yet, and when its reading is old", () => {
		const second = "33333333-3333-4333-8333-333333333333";
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ email: "fresh@example.com" }), account({ id: second, email: "old@example.com", isDefault: false })]}
			limits={[reading({ accountId: second, observedAt: "2026-11-30T09:00:00Z", windows: [
				{ id: "five_hour", label: "Session (5h)", usedPercent: 10, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" },
			] })]}
		/>);
		expect(screen.getByText("No usage reported yet.")).toBeInTheDocument();
		expect(screen.getByText(/Last account report 3 hours ago · May be out of date/)).toBeInTheDocument();
	});

	it("does not invent zero usage after a reset", () => {
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ email: "claude@example.com" })]}
			limits={[reading({ windows: [
				{ id: "five_hour", label: "Session (5h)", usedPercent: 80, durationMinutes: 300, resetsAt: "2026-11-30T11:30:00Z" },
			] })]}
		/>);
		expect(screen.queryByRole("progressbar")).toBeNull();
		expect(screen.getByText("Reset since this reading")).toBeInTheDocument();
	});

	it("warns when the vendor refuses the account until a time, and not once that time has passed", () => {
		const { rerender } = render(<CloudUsageLimits
			now={now}
			accounts={[account({ email: "claude@example.com" })]}
			limits={[reading({ status: "rejected", limitedUntil: "2026-11-30T14:00:00Z" })]}
		/>);
		expect(screen.getByText(`Limit reached · available again ${formatResetTime("2026-11-30T14:00:00Z", now, "en")}`)).toBeInTheDocument();

		rerender(<CloudUsageLimits
			now={new Date("2026-11-30T15:00:00Z")}
			accounts={[account({ email: "claude@example.com" })]}
			limits={[reading({ status: "rejected", limitedUntil: "2026-11-30T14:00:00Z" })]}
		/>);
		expect(screen.queryByText(/Limit reached/)).not.toBeInTheDocument();
	});

	it("marks a signed-out account and keeps its last numbers labelled as old", () => {
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ email: "claude@example.com", validationState: "invalid" })]}
			limits={[reading({ windows: [
				{ id: "seven_day", label: "Weekly", usedPercent: 30, durationMinutes: 10080, resetsAt: "2026-12-03T09:00:00Z" },
			] })]}
		/>);
		expect(screen.getByText(/^Signed out · Last account report/)).toBeInTheDocument();
		expect(screen.getByRole("progressbar", { name: "Weekly: 30% used" })).toBeInTheDocument();
	});

	it("says how to see limits without a Claude or Codex subscription account", () => {
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ credentialType: "anthropic_api_key" }), account({ id: "44444444-4444-4444-8444-444444444444", agent: "opencode", credentialType: "opencode_api_key" })]}
			limits={[]}
		/>);
		expect(screen.getByText("No Cloud subscription logins")).toBeInTheDocument();
		expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
	});

	it("shows pace projection and runs-out warning for fresh readings", () => {
		render(<CloudUsageLimits
			now={now}
			accounts={[account({ email: "claude@example.com" })]}
			limits={[reading({ observedAt: "2026-11-30T11:55:00Z", windows: [
				{ id: "five_hour", label: "Session (5h)", observedAt: "2026-11-30T11:55:00Z", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T14:55:00Z" },
				{ id: "seven_day", label: "Weekly", observedAt: "2026-11-30T11:55:00Z", usedPercent: 25, durationMinutes: 10080, resetsAt: "2026-12-04T00:00:00Z" },
			] })]}
		/>);
		expect(screen.getByText("At this pace it runs out in 1h 55m")).toBeInTheDocument();
		expect(screen.getByText("At this pace: about 50% used by the reset")).toBeInTheDocument();
	});

	it("hides pace projection when the reading is stale, reset, signed out, or limited", () => {
		const staleId = "33333333-3333-4333-8333-333333333333";
		const signedOutId = "66666666-6666-4666-8666-666666666666";
		const limitedId = "77777777-7777-4777-8777-777777777777";
		const resetId = "88888888-8888-4888-8888-888888888888";
		render(<CloudUsageLimits
			now={now}
			accounts={[
				account({ id: staleId, email: "stale@example.com" }),
				account({ id: signedOutId, email: "signedout@example.com", isDefault: false, validationState: "invalid" }),
				account({ id: limitedId, email: "limited@example.com", isDefault: false }),
				account({ id: resetId, email: "reset@example.com", isDefault: false }),
			]}
			limits={[
				reading({ accountId: staleId, observedAt: "2026-11-30T09:00:00Z", windows: [
					{ id: "five_hour", label: "Session (5h)", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T13:00:00Z" },
				] }),
				reading({ accountId: signedOutId, observedAt: "2026-11-30T11:55:00Z", windows: [
					{ id: "five_hour", label: "Session (5h)", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T14:55:00Z" },
				] }),
				reading({ accountId: limitedId, status: "rejected", limitedUntil: "2026-11-30T14:00:00Z", observedAt: "2026-11-30T11:55:00Z", windows: [
					{ id: "five_hour", label: "Session (5h)", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T14:55:00Z" },
				] }),
				reading({ accountId: resetId, observedAt: "2026-11-30T11:55:00Z", windows: [
					{ id: "five_hour", label: "Session (5h)", usedPercent: 50, durationMinutes: 300, resetsAt: "2026-11-30T11:58:00Z" },
				] }),
			]}
		/>);
		expect(screen.queryByText(/At this pace/)).not.toBeInTheDocument();
	});
});

it("dates a retained model measurement independently and retires it at reset or login replacement", () => {
	const t0 = "2026-11-30T03:58:00Z";
	const t1 = "2026-11-30T11:58:00Z";
	const resetsAt = "2026-11-30T12:58:00Z";
	const weekly = { id: "seven_day", label: "Weekly", observedAt: t1, usedPercent: 20 };
	const fable = { id: "model:scope-a", label: "Weekly · Fable", observedAt: t0, usedPercent: 89, resetsAt };
	const page = (model: CloudCpAgentAccountLimits["windows"][number], time = now, validatedAt?: string) =>
		<CloudUsageLimits now={time} accounts={[account({ validatedAt })]} limits={[reading({ observedAt: t1, windows: [weekly, model] })]} />;
	const { rerender } = render(page(fable));
	expect(screen.getByText(/Last account report 2 minutes ago/)).toBeInTheDocument();
	const bar = () => screen.getByRole("progressbar", { name: "Weekly · Fable: 89% used" });
	expect(bar()).toHaveAccessibleDescription(/Showing numbers from 8 hours ago · May be out of date/);
	rerender(page({ ...fable, observedAt: undefined }));
	expect(bar()).toHaveAccessibleDescription(/Last known value · measurement time unknown/);
	rerender(page(fable, now, "2026-11-30T09:00:00Z"));
	expect(screen.queryByText(/Fable/)).toBeNull();
	rerender(page(fable, new Date(resetsAt)));
	expect(screen.getByText("Reset since this reading")).toBeInTheDocument();
	expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "20");
	expect(screen.queryByText(/8 hours ago/)).toBeNull();
});

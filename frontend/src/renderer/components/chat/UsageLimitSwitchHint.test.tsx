import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { UsageLimitSwitchHint } from "./UsageLimitSwitchHint";

type Agent = { id: string; installation: { state: string }; authentication: { state: string } };
const readiness = vi.hoisted(() => ({ agents: undefined as Agent[] | undefined }));
const hostSettings = vi.hoisted(() => ({ value: undefined as { chatHarnesses?: string[] } | undefined }));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({
	useEnsureAgentReadiness: () => true,
	useAgentReadinessQuery: () => ({ data: readiness.agents ? { agents: readiness.agents } : undefined }),
}));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: hostSettings.value }) }));

const agent = (id: string, installation = "installed", authentication = "authorized"): Agent =>
	({ id, installation: { state: installation }, authentication: { state: authentication } });
const hint = () => screen.queryByTestId("usage-limit-switch-hint");

beforeEach(() => {
	readiness.agents = undefined;
	hostSettings.value = undefined;
});

describe("UsageLimitSwitchHint", () => {
	it("points at the agent picker when another agent can take the chat", () => {
		readiness.agents = [agent("codex"), agent("claude-code")];
		render(<UsageLimitSwitchHint currentHarness="codex" />);
		expect(hint()).toHaveTextContent("To keep going now, pick another agent below.");
	});

	it("says nothing until this host's agents are known", () => {
		render(<UsageLimitSwitchHint currentHarness="codex" />);
		expect(hint()).not.toBeInTheDocument();
	});

	it("says nothing when the limited agent is the only one that can be used", () => {
		readiness.agents = [
			agent("codex"),
			agent("claude-code", "not_installed"),
			agent("cursor", "installed", "unauthorized"),
		];
		render(<UsageLimitSwitchHint currentHarness="codex" />);
		expect(hint()).not.toBeInTheDocument();
	});

	it("counts only agents this host can run in a chat", () => {
		readiness.agents = [agent("codex"), agent("claude-code")];
		hostSettings.value = { chatHarnesses: ["codex"] };
		const view = render(<UsageLimitSwitchHint currentHarness="codex" />);
		expect(hint()).not.toBeInTheDocument();

		hostSettings.value = { chatHarnesses: ["codex", "claude-code"] };
		view.rerender(<UsageLimitSwitchHint currentHarness="codex" />);
		expect(hint()).toBeInTheDocument();
	});
});

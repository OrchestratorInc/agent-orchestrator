import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { UsageLimitSwitchHint } from "./UsageLimitSwitchHint";

type Agent = { id: string; installation: { state: string }; authentication: { state: string } };
const readiness = vi.hoisted(() => ({ agents: undefined as Agent[] | undefined }));
const hostSettings = vi.hoisted(() => ({ value: undefined as { chatHarnesses?: string[]; limitAgentFallbacks?: string[] } | undefined }));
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

	it("offers to switch this chat, and to set fallback agents, when none are set", () => {
		readiness.agents = [agent("codex"), agent("claude-code"), agent("cursor"), agent("opencode")];
		hostSettings.value = { limitAgentFallbacks: [] };
		const openGlobalSettings = vi.fn();
		useUiStore.setState({ openGlobalSettings });
		const onPick = vi.fn();
		render(<UsageLimitSwitchHint currentHarness="codex" onPick={onPick} />);

		expect(hint()).toHaveTextContent("No fallback agent is set.");
		// The first two that could take the chat; the picker below has the rest.
		expect(screen.getAllByRole("button", { name: /^Use / }).map((button) => button.textContent)).toEqual(["Use Claude Code", "Use Cursor"]);
		fireEvent.click(screen.getByRole("button", { name: "Use Claude Code" }));
		expect(onPick).toHaveBeenCalledWith("claude-code");

		fireEvent.click(screen.getByRole("button", { name: "Switch automatically next time" }));
		expect(openGlobalSettings).toHaveBeenCalledWith("general", { focusSetting: "Switch agent at a usage limit" });
	});

	it("keeps to the picker hint when fallback agents are set or the daemon predates them", () => {
		readiness.agents = [agent("codex"), agent("claude-code")];
		hostSettings.value = { limitAgentFallbacks: ["claude-code"] };
		const view = render(<UsageLimitSwitchHint currentHarness="codex" onPick={vi.fn()} />);
		expect(hint()).toHaveTextContent("To keep going now, pick another agent below.");

		hostSettings.value = {};
		view.rerender(<UsageLimitSwitchHint currentHarness="codex" onPick={vi.fn()} />);
		expect(hint()).toHaveTextContent("To keep going now, pick another agent below.");
	});

	it("leaves the setting link out for a remote host", () => {
		readiness.agents = [agent("codex"), agent("claude-code")];
		hostSettings.value = { limitAgentFallbacks: [] };
		render(<UsageLimitSwitchHint currentHarness="codex" hostId="remote-1" onPick={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Use Claude Code" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Switch automatically next time" })).not.toBeInTheDocument();
	});
});

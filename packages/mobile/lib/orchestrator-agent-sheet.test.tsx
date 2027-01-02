import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";

const connected = (...agents: string[]) => agents.map((provider) => ({ id: provider, provider, label: "default", validationState: "valid" }));
const cloud = vi.hoisted(() => ({ connections: [] as object[], chatHarnesses: ["claude-code", "codex", "cursor"], connectionsError: null, refreshConnections: vi.fn(async () => {}) }));
const getAgents = vi.hoisted(() => vi.fn());
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => cloud }));
vi.mock("./AgentPickerSheet", () => ({ AgentPickerSheet: "AgentPickerSheet" }));
vi.mock("./api", () => ({ getAgents, refreshAgents: getAgents }));
vi.mock("./agentError", () => ({ agentErrorCopy: () => "failed" }));
vi.mock("./haptics", () => ({ haptics: { error: vi.fn() } }));
vi.mock("./RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("./backNavigation", () => ({ backOr: vi.fn() }));
vi.mock("./store", () => ({ hostConfig: () => null, useAppSelector: () => null, useAppSnapshot: () => () => ({}) }));
vi.mock("expo-router", () => ({ Stack: { Screen: () => null }, useRouter: () => ({}), useLocalSearchParams: () => ({ hostId: "orchestrator-cloud", mode: "chat", selected: "codex" }) }));

import AgentSheetRoute from "../app/sheets/agent";

it("lists the agents Cloud can run an orchestrator on now, dropping one disconnected while it is open", async () => {
	cloud.connections = connected("codex", "claude-code", "agy");
	let tree!: ReactTestRenderer;
	await act(async () => { tree = create(<AgentSheetRoute />); });
	const listed = () => tree.root.find((node) => (node.type as unknown) === "AgentPickerSheet").props.agents.map((agent: { id: string; selectable: boolean }) => [agent.id, agent.selectable]);
	expect(listed()).toEqual([["claude-code", true], ["codex", true]]);
	expect(cloud.refreshConnections).toHaveBeenCalledTimes(1);
	cloud.connections = connected("claude-code");
	await act(async () => { tree.update(<AgentSheetRoute />); });
	expect(listed()).toEqual([["claude-code", true]]);
	expect(getAgents).not.toHaveBeenCalled();
});

import { useEffect, useState } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionInterfaceTransition } from "../chat/api";
import { agentSwitchSettled, agentSwitchTargetOf, runningAgentSwitch } from "./agentSwitch";
import { useAgentSwitchOutcome } from "./useAgentSwitchOutcome";

const toCodex = { id: "t1", phase: "draining", sourceHarness: "claude-code", targetHarness: "codex" } as SessionInterfaceTransition;
type Props = { harness: string; transition?: SessionInterfaceTransition; session?: object };

let renderer: ReactTestRenderer | undefined;
let started: string | undefined;
let land: (read: boolean) => void;
const read = vi.fn(() => new Promise<boolean>((resolve) => { land = resolve; }));

// The Cloud chat's started switch, kept and settled as its screen does.
function Chat({ harness, transition, session }: Props) {
	const [switchedTo, setSwitchedTo] = useState<string>();
	const running = runningAgentSwitch(transition);
	const target = agentSwitchTargetOf(running);
	useEffect(() => { if (target) setSwitchedTo(target); }, [target]);
	useEffect(() => { if (switchedTo && agentSwitchSettled(switchedTo, harness, transition)) setSwitchedTo(undefined); }, [harness, switchedTo, transition]);
	useAgentSwitchOutcome({ runningId: running?.id, started: Boolean(switchedTo), session, read, onRead: () => setSwitchedTo(undefined) });
	started = switchedTo;
	return null;
}
const show = (props: Props) => act(async () => { if (renderer) renderer.update(<Chat {...props} />); else renderer = create(<Chat {...props} />); });
const landed = (ok: boolean) => act(async () => { land(ok); });

beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); read.mockClear(); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

it("lets go of a switch another device overtook, once the session has been read", async () => {
	await show({ harness: "claude-code", transition: toCodex });
	expect(started).toBe("codex");
	await show({ harness: "claude-code" });
	expect(started).toBe("codex");
	await landed(true);
	expect(started).toBeUndefined();
	expect(read).toHaveBeenCalledTimes(1);
});

it("keeps the switch through a failed read, and reads again when the session next lands", async () => {
	const before = {};
	await show({ harness: "claude-code", transition: toCodex, session: before });
	await show({ harness: "claude-code", session: before });
	await landed(false);
	expect(started).toBe("codex");
	expect(read).toHaveBeenCalledTimes(1);
	await show({ harness: "claude-code", session: {} });
	expect(read).toHaveBeenCalledTimes(2);
	expect(started).toBe("codex");
	await landed(true);
	expect(started).toBeUndefined();
});

it("leaves a newer switch alone when the read for the last one lands late", async () => {
	await show({ harness: "claude-code", transition: toCodex });
	await show({ harness: "claude-code" });
	await show({ harness: "claude-code", transition: { ...toCodex, id: "t2", targetHarness: "grok" } });
	await landed(true);
	expect(started).toBe("grok");
});

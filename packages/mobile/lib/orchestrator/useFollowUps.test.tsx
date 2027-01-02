import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OrchestratorBackend } from "./backend";
import type { FollowUp } from "./followUps";
import { type FollowUps, useFollowUps } from "./useFollowUps";

const reminder = (id: string): FollowUp => ({ id, kind: "timer", target: "user", instruction: "Send the notes", status: "open" });
let listFollowUps = vi.fn<(projectId: string) => Promise<FollowUp[]>>();
let cancelFollowUp = vi.fn<(projectId: string, id: string) => Promise<void>>();
// A new object each time, as Cloud makes whenever the account is read.
const backend = () => ({ listFollowUps, cancelFollowUp }) as unknown as OrchestratorBackend;

let renderer: ReactTestRenderer | undefined;
let shown: FollowUps;
function Harness(props: Partial<Parameters<typeof useFollowUps>[0]>) {
	shown = useFollowUps({ backend: backend(), projectId: "p1", active: true, ...props });
	return null;
}
const show = (props: Partial<Parameters<typeof useFollowUps>[0]> = {}) => act(async () => { if (renderer) renderer.update(<Harness {...props} />); else renderer = create(<Harness {...props} />); });

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	listFollowUps = vi.fn(async () => [reminder("a"), reminder("b")]);
	cancelFollowUp = vi.fn(async () => {});
});
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

it("asks as it comes into view and as a turn ends, not on a new backend or out of view", async () => {
	await show({ active: false });
	expect(listFollowUps).not.toHaveBeenCalled();
	await show();
	await show();
	expect(listFollowUps).toHaveBeenCalledTimes(1);
	await show({ revision: "turn-2" });
	expect(listFollowUps).toHaveBeenCalledTimes(2);
	await show({ active: false, revision: "turn-3" });
	expect(listFollowUps).toHaveBeenCalledTimes(2);
	// What was read, and the way to remove it, stay while another page covers it.
	expect(shown.list).toHaveLength(2);
	expect(shown.remove).toBeDefined();
	await show({ revision: "turn-3" });
	expect(listFollowUps).toHaveBeenCalledTimes(3);
});

it("keeps one that could not be removed, and reads the list again", async () => {
	await show();
	cancelFollowUp.mockRejectedValueOnce(new Error("It already went off."));
	await act(async () => { await expect(shown.remove!("a")).rejects.toThrow("It already went off."); });
	expect(shown.list).toHaveLength(2);
	expect(listFollowUps).toHaveBeenCalledTimes(2);
	listFollowUps.mockResolvedValue([reminder("b")]);
	await act(async () => { await shown.remove!("a"); });
	expect(shown.list?.map(({ id }) => id)).toEqual(["b"]);
});

it("keeps the list and says so when a later read fails, until one works", async () => {
	await show();
	listFollowUps.mockRejectedValueOnce(new Error("Your machine is busy."));
	await show({ revision: "turn-2" });
	expect(shown.list).toHaveLength(2);
	expect(shown.error).toBeTruthy();
	await act(async () => shown.read());
	expect(shown.list).toHaveLength(2);
	expect(shown.error).toBeUndefined();
});

it("offers no removal to someone who can't change it, and reads nothing where they aren't offered", async () => {
	await show({ readOnly: true });
	expect(shown.list).toHaveLength(2);
	expect(shown.remove).toBeUndefined();
	await show({ projectId: "p2", backend: {} as OrchestratorBackend });
	expect(shown.list).toBeUndefined();
	expect(listFollowUps).toHaveBeenCalledTimes(1);
});

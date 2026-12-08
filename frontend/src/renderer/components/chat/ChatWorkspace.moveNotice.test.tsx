import { appI18n } from "../../i18n";
import { expect, it, vi } from "vitest";
import { controllerNotice } from "./ChatWorkspace";

const t = appI18n.t.bind(appI18n);
const stopped = { controller: { state: "stopped" as const }, onResume: vi.fn() };

it("says nothing about a stopped agent while its session moves", () => {
	expect(controllerNotice({ ...stopped, moving: "MacBook B" }, t)).toBeNull();
});

it("points a moved chat to where it continues", () => {
	const open = vi.fn();
	const notice = controllerNotice({ ...stopped, movedTo: { label: "MacBook B", sessionId: "web-9", open } }, t);
	expect(notice).toMatchObject({ title: "Moved to MacBook B", resume: { label: "Open session" } });
	notice?.resume?.onClick();
	expect(open).toHaveBeenCalled();
});

it("offers Finish move and Keep it here for a move that did not finish", () => {
	const finish = vi.fn();
	const keepHere = vi.fn();
	const notice = controllerNotice({ ...stopped, pendingMove: { label: "MacBook B", keeping: false, finish, keepHere } }, t);
	expect(notice).toMatchObject({ resume: { label: "Finish move", pending: false }, shell: { label: "Keep it here", pending: false } });
	notice?.resume?.onClick();
	notice?.shell?.onClick();
	expect(finish).toHaveBeenCalled();
	expect(keepHere).toHaveBeenCalled();
});

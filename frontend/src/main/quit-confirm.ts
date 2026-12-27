import type { QuitCheck } from "./desktop-shutdown";
import type { QuitConfirmRequest } from "../shared/shortcuts";

export function createQuitConfirmController(options: {
	canConfirm(): boolean;
	hasUnsavedFiles?(): boolean;
	requestConfirm(work?: QuitConfirmRequest["work"]): void;
	quit(filesAccepted?: boolean): void;
	cancelStop?(): void;
}) {
	let pending: "menu" | "checking" | "files" | "recheck" | "approved" | { requestId: number } | undefined;
	let nextId = 0;
	let checkedGeneration: number | undefined;
	let checked: QuitCheck | undefined;

	function proceed() {
		pending = "approved";
		options.quit();
	}

	function awaitingStop() {
		return pending === "checking" || pending === "recheck" || typeof pending === "object";
	}

	return {
		awaitingStop,
		takeFilePrompt() {
			if (pending !== "files") return false;
			pending = undefined;
			return true;
		},
		takeCheckedWork() {
			const work = checked;
			checked = undefined;
			return work;
		},
		menuQuit(fromShortcut: boolean): void {
			if (typeof pending === "object" || pending === "files") return options.quit();
			if (awaitingStop() || pending === "approved") return;
			checkedGeneration = undefined;
			if (!fromShortcut || pending || !options.canConfirm()) {
				pending = undefined;
				options.quit();
				return;
			}
			pending = options.hasUnsavedFiles?.() ? "files" : "menu";
			options.requestConfirm();
		},
		interceptStop(generation: number, read?: () => Promise<QuitCheck>): boolean {
			if (pending === "checking" || typeof pending === "object") return true;
			if (pending === "approved" && generation === checkedGeneration) {
				pending = undefined;
				return false;
			}
			const approved = pending === "recheck" && generation === checkedGeneration ? checked : undefined;
			checked = undefined;
			if (!read) return false;
			checkedGeneration = generation;
			pending = "checking";
			const requestId = ++nextId;
			void read().catch(() => ({ sessions: [], incomplete: true, version: "" })).then((risk) => {
				if (pending !== "checking" || requestId !== nextId) return;
				checked = risk;
				if ((!risk.incomplete && !risk.sessions.length) || risk.version === approved?.version) return proceed();
				pending = { requestId };
				options.requestConfirm({ sessions: risk.sessions, incomplete: risk.incomplete, requestId });
			});
			return true;
		},
		resolve(confirmed: boolean, requestId?: number): void {
			if (typeof pending === "object" && requestId === pending.requestId) {
				pending = confirmed ? "recheck" : undefined;
				if (confirmed) options.quit();
				else options.cancelStop?.();
			} else if ((pending === "menu" || pending === "files") && requestId === undefined) {
				const files = pending === "files";
				pending = undefined;
				if (confirmed) options.quit(files);
				else if (files) options.cancelStop?.();
			}
		},
		reset(): void {
			checked = undefined;
			if (pending && pending !== "menu" && pending !== "approved") options.cancelStop?.();
			pending = undefined;
		},
	};
}

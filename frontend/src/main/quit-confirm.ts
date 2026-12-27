import type { QuitRisk } from "../shared/quit-risk";
import type { QuitConfirmRequest } from "../shared/shortcuts";

export function createQuitConfirmController(options: {
	canConfirm(): boolean;
	hasUnsavedFiles?(): boolean;
	requestConfirm(work?: QuitConfirmRequest["work"]): void;
	quit(filesAccepted?: boolean): void;
	cancelStop?(): void;
}) {
	let pending: "menu" | "checking" | "files" | "approved" | { requestId: number } | undefined;
	let nextId = 0;
	let checkedGeneration: number | undefined;

	function proceed() {
		pending = "approved";
		options.quit();
	}

	function awaitingStop() {
		return pending === "checking" || typeof pending === "object";
	}

	return {
		awaitingStop,
		menuQuit(fromShortcut: boolean): void {
			if (typeof pending === "object") return options.quit();
			if (pending === "checking" || pending === "approved") return;
			checkedGeneration = undefined;
			if (!fromShortcut || pending || !options.canConfirm()) {
				pending = undefined;
				options.quit();
				return;
			}
			pending = options.hasUnsavedFiles?.() ? "files" : "menu";
			options.requestConfirm();
		},
		interceptStop(generation: number, read?: () => Promise<QuitRisk>): boolean {
			if (awaitingStop()) return true;
			if (pending === "approved" && generation === checkedGeneration) {
				pending = undefined;
				return false;
			}
			if (!read) return false;
			checkedGeneration = generation;
			pending = "checking";
			const requestId = ++nextId;
			void read().catch(() => ({ sessions: [], incomplete: true })).then((risk) => {
				if (pending !== "checking" || requestId !== nextId) return;
				if (!risk.sessions.length && !risk.incomplete) return proceed();
				pending = { requestId };
				options.requestConfirm({ ...risk, requestId });
			});
			return true;
		},
		resolve(confirmed: boolean, requestId?: number): void {
			if (typeof pending === "object" && requestId === pending.requestId) {
				pending = undefined;
				if (confirmed) proceed();
				else options.cancelStop?.();
			} else if ((pending === "menu" || pending === "files") && requestId === undefined) {
				const files = pending === "files";
				pending = undefined;
				if (confirmed) options.quit(files);
				else if (files) options.cancelStop?.();
			}
		},
		reset(): void {
			if (pending && pending !== "menu" && pending !== "approved") options.cancelStop?.();
			pending = undefined;
		},
	};
}

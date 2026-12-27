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
		if (pending !== "files" && options.hasUnsavedFiles?.()) {
			pending = "files";
			options.requestConfirm();
			return;
		}
		const filesAccepted = pending === "files";
		pending = "approved";
		options.quit(filesAccepted);
	}

	return {
		menuQuit(fromShortcut: boolean): void {
			if (typeof pending === "object") return options.quit();
			if (pending && pending !== "menu") return;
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
			if (pending === "approved" && generation === checkedGeneration) return false;
			if (pending === "checking" || pending === "files" || typeof pending === "object") return true;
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
			if ((typeof pending === "object" && requestId === pending.requestId) || (pending === "files" && requestId === undefined)) {
				if (confirmed) proceed();
				else {
					pending = undefined;
					options.cancelStop?.();
				}
			} else if (pending === "menu" && requestId === undefined) {
				pending = undefined;
				if (confirmed) options.quit();
			}
		},
		reset(): void {
			if (pending && pending !== "menu" && pending !== "approved") options.cancelStop?.();
			pending = undefined;
		},
	};
}

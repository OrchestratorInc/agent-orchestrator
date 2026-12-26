import type { QuitRisk } from "../shared/quit-risk";
import type { QuitConfirmRequest } from "../shared/shortcuts";

export function createQuitConfirmController(options: {
	canConfirm(): boolean;
	requestConfirm(work?: QuitConfirmRequest["work"]): void;
	quit(): void;
	cancelStop?(): void;
}) {
	let pending: "menu" | "checking" | "approved" | { requestId: number } | undefined;
	let nextId = 0;

	function proceed() {
		pending = "approved";
		options.quit();
	}

	return {
		menuQuit(fromShortcut: boolean): void {
			if (pending && pending !== "menu") return;
			if (!fromShortcut || pending || !options.canConfirm()) {
				pending = undefined;
				options.quit();
				return;
			}
			pending = "menu";
			options.requestConfirm();
		},
		interceptStop(read: () => Promise<QuitRisk>): boolean {
			if (pending === "approved") {
				pending = undefined;
				return false;
			}
			if (pending === "checking" || typeof pending === "object") return true;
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
			} else if (pending === "menu" && requestId === undefined) {
				pending = undefined;
				if (confirmed) options.quit();
			}
		},
		reset(): void {
			if (typeof pending === "object" || pending === "checking") options.cancelStop?.();
			pending = undefined;
		},
	};
}

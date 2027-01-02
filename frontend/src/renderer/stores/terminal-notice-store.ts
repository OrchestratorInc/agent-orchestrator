import { create } from "zustand";
import type { SettledTerminalNotices } from "../lib/cloud-terminal-notices";

const STORAGE_KEY = "ao.cloud.terminal-notices-settled";
const KEPT_SESSIONS = 200;

function load(): Record<string, SettledTerminalNotices> {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
		if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as Record<string, SettledTerminalNotices>;
	} catch {}
	return {};
}

interface TerminalNoticeState {
	settled: Record<string, SettledTerminalNotices>;
	settle: (sessionId: string, slot: keyof SettledTerminalNotices, sequence: number) => void;
}

/** Which notices of a Cloud terminal were dismissed or are over, so a reload does not bring them back. */
export const useTerminalNoticeStore = create<TerminalNoticeState>((set, get) => ({
	settled: load(),
	settle: (sessionId, slot, sequence) => {
		const { [sessionId]: current, ...others } = get().settled;
		if ((current?.[slot] ?? 0) >= sequence) return;
		const settled = Object.fromEntries([...Object.entries(others), [sessionId, { ...current, [slot]: sequence }]].slice(-KEPT_SESSIONS));
		try {
			window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settled));
		} catch {}
		set({ settled });
	},
}));

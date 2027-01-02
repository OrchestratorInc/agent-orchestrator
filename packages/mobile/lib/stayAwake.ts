import { ApiError, apiRequest } from "./api";
import type { ServerConfig } from "./config";
import { userFacingError } from "./connectionError";

export type StayAwake = {
	on: boolean;
	pauseReason?: "low_battery" | "critical_heat" | "battery_unknown";
	needsLidOpen: boolean;
};

const PATH = "/api/v1/stay-awake";
const SET_TIMEOUT_MS = 25_000; // releasing each hold can take the Mac 5 seconds

async function parse(res: Response): Promise<StayAwake | null> {
	const data = await res.json();
	if (data?.supported !== true) return null;
	const reason = data.pauseReason;
	return {
		on: data.on === true,
		pauseReason: reason === "low_battery" || reason === "critical_heat" || reason === "battery_unknown" ? reason : undefined,
		needsLidOpen: data.needsLidOpen === true,
	};
}

export async function getStayAwake(cfg: ServerConfig): Promise<StayAwake | null> {
	try {
		return await parse(await apiRequest(cfg, PATH));
	} catch (error) {
		if (error instanceof ApiError && (error.status === 404 || error.status === 501)) return null;
		throw error;
	}
}

export async function setStayAwake(cfg: ServerConfig, on: boolean): Promise<StayAwake | null> {
	return parse(await apiRequest(cfg, PATH, { method: "PUT", body: JSON.stringify({ on }) }, SET_TIMEOUT_MS));
}

export function stayAwakeNote(state: StayAwake): string | undefined {
	if (!state.on) return undefined;
	switch (state.pauseReason) {
		case "low_battery": return "Paused: battery low. Resumes when it charges.";
		case "critical_heat": return "Paused while this Mac cools down. Turn it off and on to retry.";
		case "battery_unknown": return "Paused: battery status unavailable. Turn it off and on to retry.";
	}
	return state.needsLidOpen ? "Keep the lid open. This Mac still sleeps when it's closed." : undefined;
}

export function stayAwakeError(error: unknown): string {
	if (error instanceof ApiError && error.code === "VIEW_ONLY") return "This machine gives your devices view only access.";
	return userFacingError(error);
}

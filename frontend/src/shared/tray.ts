export type TrayAttentionZone = "action" | "merge";

export type TraySessionEntry = {
	projectId: string;
	projectName: string;
	sessionId: string;
	title: string;
	zone: TrayAttentionZone;
};

/** PNG data URLs of a bot's mascot, drawn at 1x and 2x of the menu icon size. */
export type TrayOrchestratorIcon = {
	x1: string;
	x2: string;
};

export type TrayOrchestratorEntry = {
	projectId: string;
	hostId?: string;
	name: string;
	icon?: TrayOrchestratorIcon;
};

/** The Stay Awake row's icon: the app's Coffee icon while off, its Check icon while on. */
export type TrayStayAwakeIcons = { off: TrayOrchestratorIcon; on: TrayOrchestratorIcon };

export type TrayAttentionState = {
	sessions: TraySessionEntry[];
	orchestrators?: TrayOrchestratorEntry[];
	stayAwakeIcons?: TrayStayAwakeIcons;
};

export type TrayOpenOrchestratorTarget = {
	projectId: string;
	hostId?: string;
};

export const TRAY_MENU_ICON_POINTS = 18;

export const TRAY_SET_ATTENTION_STATE_CHANNEL = "tray:setAttentionState";
export const TRAY_OPEN_ORCHESTRATOR_CHANNEL = "tray:openOrchestrator";
export const TRAY_RENDERER_READY_CHANNEL = "tray:rendererReady";

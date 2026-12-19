import { useCallback, useEffect, useRef, useState } from "react";
import { encodeFold, foldPose, readHubMessage, type FoldPose, type ScreenConfig } from "../../shared/devices/device-screen";

/** How long a new screen must hold before it shows, so one the hub only passes through never does. */
export const SCREEN_SETTLE_MS = 500;
/** The longest the picture stays dark after a Duo's hinge moves, waiting for the display it lights. */
export const FOLD_LEAD_MS = 3_000;

const shape = (screen: ScreenConfig) => `${screen.screenId} ${screen.orientation} ${screen.width}x${screen.height}`;

export type HubScreen = {
	/** What the hub last said of the simulator's screen, once it held. */
	screen?: ScreenConfig;
	/** A new display or way up is on its way: its picture would show sideways in the old shape. */
	changing: boolean;
	/** A fold asked for and not yet answered. */
	folding?: FoldPose;
	/** Feed every message from the input socket. */
	onMessage: (data: unknown) => void;
	onSocketClosed: () => void;
	fold: (pose: FoldPose, send: (frame: ArrayBuffer) => void) => void;
};

/**
 * An iOS simulator's screen as the device hub reports it on the input socket:
 * which display is lit, which way up, and whether it folds. A Duo's hinge
 * moves about a second before the hub lights the other display, so the
 * picture goes dark with the hinge and comes back with the new display.
 */
export function useHubScreen(deviceId: string, onFoldFailed: () => void): HubScreen {
	const [screen, setScreen] = useState<ScreenConfig>();
	const [changing, setChanging] = useState(false);
	const [folding, setFolding] = useState<FoldPose>();
	const shown = useRef<ScreenConfig | undefined>(undefined);
	const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
	const lead = useRef<ReturnType<typeof setTimeout>>(undefined);
	const request = useRef(0);
	const failed = useRef(onFoldFailed);
	failed.current = onFoldFailed;

	const show = useCallback((next: ScreenConfig) => {
		shown.current = next;
		setScreen(next);
	}, []);
	const endLead = useCallback(() => {
		clearTimeout(lead.current);
		lead.current = undefined;
	}, []);

	useEffect(() => {
		shown.current = undefined;
		setScreen(undefined);
		setChanging(false);
		setFolding(undefined);
		return () => {
			clearTimeout(settle.current);
			settle.current = undefined;
			clearTimeout(lead.current);
			lead.current = undefined;
		};
	}, [deviceId]);

	const onMessage = useCallback((data: unknown) => {
		const message = readHubMessage(data);
		if (!message) return;
		if (message.kind === "fold") {
			if (message.requestId !== request.current) return;
			setFolding(undefined);
			if (!message.ok) failed.current();
			return;
		}
		const next = message.config;
		const current = shown.current;
		clearTimeout(settle.current);
		settle.current = undefined;
		if (!current) {
			endLead();
			show(next);
			setChanging(false);
			return;
		}
		const pose = foldPose(next);
		if (pose && pose !== foldPose(current) && next.screenId === current.screenId) {
			show(next);
			setChanging(true);
			endLead();
			lead.current = setTimeout(() => {
				lead.current = undefined;
				// A display still settling lifts the dark itself when it shows.
				if (!settle.current) setChanging(false);
			}, FOLD_LEAD_MS);
			return;
		}
		if (shape(next) === shape(current)) {
			show(next);
			if (!lead.current) setChanging(false);
			return;
		}
		setChanging(true);
		settle.current = setTimeout(() => {
			settle.current = undefined;
			endLead();
			show(next);
			setChanging(false);
		}, SCREEN_SETTLE_MS);
	}, [endLead, show]);

	const onSocketClosed = useCallback(() => setFolding(undefined), []);

	const fold = useCallback((pose: FoldPose, send: (frame: ArrayBuffer) => void) => {
		request.current += 1;
		setFolding(pose);
		send(encodeFold(request.current, pose).buffer);
	}, []);

	return { screen, changing, folding, onMessage, onSocketClosed, fold };
}

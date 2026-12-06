import { SHELL_SPRING } from "./motion";

/** Shared shell panel spring: left sidebar, topbar padding, etc. The inspector rail uses its CSS twin (INSPECTOR_SPRING_EASING). */
export const SHELL_PANEL_SPRING = { type: "spring", stiffness: 420, damping: 40, mass: 0.6 } as const;

/** Interface v2's shell slide: SHELL_SPRING, which the inspector rail also
 * integrates itself. A spring, not a curve, so a toggle that reverses it
 * mid-flight keeps its velocity and turns smoothly. Its CSS twin for chrome
 * that follows the sidebar is `--ease-shell-panel` in styles.css. */
export const SHELL_PANEL_DRAWER = { type: "spring", ...SHELL_SPRING } as const;

export function shellPanelTransition(newDesktopUi: boolean): typeof SHELL_PANEL_SPRING | typeof SHELL_PANEL_DRAWER {
	return newDesktopUi ? SHELL_PANEL_DRAWER : SHELL_PANEL_SPRING;
}

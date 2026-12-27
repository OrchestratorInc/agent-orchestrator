import { isLinuxPlatform, isMacPlatform, isWindowsPlatform } from "./platform";
import { isWebApp } from "./web-app";

// A browser draws its own window frame whatever the system, so the web app
// takes the layout that leaves the least room for one: Linux's.

export function hasMacWindowChrome(): boolean {
	return !isWebApp && isMacPlatform();
}

export function hasWindowsWindowChrome(): boolean {
	return !isWebApp && isWindowsPlatform();
}

export function hasLinuxWindowChrome(): boolean {
	return isWebApp || isLinuxPlatform();
}

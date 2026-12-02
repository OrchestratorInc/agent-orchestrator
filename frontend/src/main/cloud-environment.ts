import type { CloudEnvironment } from "../shared/cloud-environment";
import { sameControlPlaneUrl } from "./cloud-control-plane-url";

/**
 * The AO Cloud API base a release build ships with: the daemon's built-in
 * default (defaultCloudControlPlaneURL in backend/internal/config/config.go),
 * which only a development override (AO_CLOUD_CONTROL_PLANE_URL) replaces.
 */
export const DEFAULT_CLOUD_CONTROL_PLANE_URL = "https://api.aoagents.dev";

/**
 * cloud_environment for the control plane the daemon reports (the one the
 * cloud client uses): production for the built-in default, other for any other
 * base, none when no control plane is configured. Only the word leaves; the
 * URL never does.
 */
export function cloudEnvironmentFor(controlPlaneUrl: string | null): CloudEnvironment {
	if (controlPlaneUrl === null || controlPlaneUrl.trim() === "") return "none";
	return sameControlPlaneUrl(controlPlaneUrl.trim(), DEFAULT_CLOUD_CONTROL_PLANE_URL) ? "production" : "other";
}

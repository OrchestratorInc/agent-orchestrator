
import { createCloudCpClient, type CloudCpClient } from "./index";

export const cloudCpFetch: typeof fetch = async () => { throw new Error("Online services are unavailable."); };

export function createRendererCloudCpClient(_baseUrl: string): CloudCpClient {
	return createCloudCpClient();
}

export function openUpgradeAfterPlanRefusal(_now?: number, _source?: string): boolean { return false; }

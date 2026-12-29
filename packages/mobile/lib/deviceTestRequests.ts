import { getAccountAccessToken } from "./account";
import { request } from "./request";

const CONTROL_PLANE = (process.env.EXPO_PUBLIC_AO_CLOUD_API_BASE_URL || "https://api.aoagents.dev").replace(/\/$/, "");

export type DeviceTestRequest = {
  id: string;
  sessionId: string;
  hostId: string;
  platform: "ios" | "android";
  buildRef: string;
  buildDigest?: string;
  testPlan: string;
  dataCapture: string;
  deviceId?: string;
  durationSeconds?: number;
  status: "pending" | "approved" | "running" | "denied" | "revoked" | "expired" | "completed";
  cancelState?: "confirmed" | "stopping" | "unknown";
  expiresAt: string;
  result?: { passed: boolean; summary: string; logs?: string };
  createdAt: string;
  updatedAt: string;
};

export async function listHostDeviceTestRequests(hostId: string, signal?: AbortSignal): Promise<DeviceTestRequest[]> {
  const access = await getAccountAccessToken();
  if (!access) throw new Error("Not signed in to AO Cloud");
  const url = `${CONTROL_PLANE}/api/cloud/v1/me/hosts/${encodeURIComponent(hostId)}/device-test-requests`;
  return request(url, {
    headers: { Authorization: `Bearer ${access}`, Accept: "application/json" },
    signal,
    timeoutMs: 10_000,
  }, async (response) => {
    if (!response.ok) throw new Error(`Failed to load device test requests (${response.status})`);
    const body = (await response.json()) as { requests: DeviceTestRequest[] };
    return body.requests ?? [];
  });
}

export async function decideDeviceTestRequest(
  hostId: string,
  requestId: string,
  action: "approve" | "deny" | "revoke",
  options?: { deviceId?: string; durationSeconds?: number },
): Promise<DeviceTestRequest | null> {
  const access = await getAccountAccessToken();
  if (!access) throw new Error("Not signed in to AO Cloud");
  const url = `${CONTROL_PLANE}/api/cloud/v1/me/hosts/${encodeURIComponent(hostId)}/device-test-requests/${encodeURIComponent(requestId)}`;
  const body: Record<string, unknown> = { action };
  if (options?.deviceId) body.deviceId = options.deviceId;
  if (options?.durationSeconds) body.durationSeconds = options.durationSeconds;
  return request(url, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    timeoutMs: 10_000,
  }, async (response) => {
    if (!response.ok) throw new Error(`Could not ${action} the request (${response.status})`);
    const result = (await response.json()) as { request: DeviceTestRequest };
    return result.request ?? null;
  });
}

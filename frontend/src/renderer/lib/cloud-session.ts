
import type { CloudAccount } from "../../shared/cloud-account";

export type { CloudAccount };

export type CloudSessionStatus = "loading" | "authenticated" | "unauthenticated";

export interface UseCloudSessionResult {
  configured: boolean;
  session: CloudAccount | null;
  status: CloudSessionStatus;
  signIn: (returnTo?: string) => void;
  signOut: () => Promise<void>;
}

export function isCloudSignInConfigured(): boolean {
	return false;
}

const localSession: UseCloudSessionResult = {
	configured: false,
	session: null,
	status: "unauthenticated",
	signIn: () => undefined,
	signOut: async () => undefined,
};

export function useCloudSession(): UseCloudSessionResult {
	return localSession;
}

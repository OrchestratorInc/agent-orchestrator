

export interface CloudGate {
	/** Whether the cloud offering is available (user toggle or flag, plus a control plane). */
	cloudEnabled: boolean;
	/** Whether the local offering is available on this daemon. */
	localEnabled: boolean;
	/** Deployment client identity; empty when unset or still loading. */
	client: string;
	/** True until the first settings fetch settles, so callers can avoid
	 * rendering a local-only UI that flips once cloud turns out to be on. */
	loading: boolean;
}

export function useCloudGate(_enabled = true): CloudGate {
	return { localEnabled: true, cloudEnabled: false, client: "", loading: false };
}

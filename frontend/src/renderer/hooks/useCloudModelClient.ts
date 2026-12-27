import { useCloudCp, type UseCloudCpResult } from "./useCloudCp";

// The account used for the request must be the one in the query key.
// The explicit call signature also builds against the earlier single-argument
// hook during the transition to the account-bound bridge.
const useAccountClient: (enabled: boolean, options: { bindAccount: true }) => UseCloudCpResult = useCloudCp;

export function useCloudModelClient(enabled = true) {
	return useAccountClient(enabled, { bindAccount: true });
}

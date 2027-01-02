import { useEffect } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { useConnectedHosts } from "../hooks/useHostConnection";
import { useSettings } from "../hooks/useSettings";
import { useTestSuite, useTestSuiteFollowsDeveloperMode } from "../hooks/useTestSuite";
import { clientForHost } from "../lib/host-clients";
import { cloudHostOrg, LOCAL_HOST } from "../lib/hosts";
import { tellTestSuite } from "../lib/test-suite-followers";

/** Takes this computer's Test suite switch to the sessions on its remote hosts and in Orchestrator Cloud: when they connect, and when it changes. */
export function TestSuiteSync() {
	useTestSuiteFollowsDeveloperMode();
	const loaded = useSettings().settings !== undefined;
	const enabled = useTestSuite();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const hosts = useConnectedHosts().filter((id) => id !== LOCAL_HOST && cloudHostOrg(id) === undefined);
	useEffect(() => {
		if (loaded && ready) void tellTestSuite(`${baseUrl} ${userId}`, enabled, (on) => client.putTestSuite({ enabled: on }));
	}, [baseUrl, client, enabled, loaded, ready, userId]);
	return loaded ? hosts.map((id) => <HostTestSuite key={id} hostId={id} enabled={enabled} />) : null;
}

/** Shown while the host is connected. */
function HostTestSuite({ hostId, enabled }: { hostId: string; enabled: boolean }) {
	useEffect(() => {
		void tellTestSuite(hostId, enabled, async (on) => {
			const { error } = await clientForHost(hostId).PATCH("/api/v1/settings/test-suite", { body: { enabled: on } });
			if (error) throw error;
		});
	}, [enabled, hostId]);
	return null;
}

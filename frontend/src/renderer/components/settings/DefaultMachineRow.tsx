import { useTranslation } from "react-i18next";
import { useTestSuite } from "../../hooks/useTestSuite";
import { LOCAL_HOST } from "../../lib/hosts";
import { useUiStore } from "../../stores/ui-store";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";

/** Which computer new chats start on, part of Test suite. A host saved without an identity can't be chosen until it is paired again. */
export function DefaultMachineRow({ hosts }: { hosts: readonly { hostId: string; label: string }[] }) {
	const { t } = useTranslation();
	const defaultHost = useUiStore((state) => state.defaultHost);
	const setDefaultHost = useUiStore((state) => state.setDefaultHost);
	const testSuite = useTestSuite();
	const paired = hosts.filter((host) => host.hostId);
	if (!testSuite || paired.length === 0) return null;
	return (
		<SettingsRow label={t("remote.newAgentsOn")} description={t("remote.newAgentsOnDescription")}>
			<SettingsOptionMenu
				aria-label={t("remote.newAgentsOn")}
				value={paired.some((host) => host.hostId === defaultHost) ? defaultHost : LOCAL_HOST}
				options={[{ value: LOCAL_HOST, label: t("remote.thisComputer") }, ...paired.map((host) => ({ value: host.hostId, label: host.label }))]}
				onChange={setDefaultHost}
			/>
		</SettingsRow>
	);
}

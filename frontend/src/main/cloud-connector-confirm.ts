import { dialog, type BaseWindow } from "electron";
import type { AppLocale } from "../shared/ui-locale";
import type { ConnectorScope } from "./cloud-connectors";
import { trayCatalogs } from "./tray-catalog.generated";

// Build consent entirely in main. The renderer cannot supply the message,
// workspace label, account label or the result of the native confirmation.
export async function confirmCloudConnectorSync(
	parent: BaseWindow,
	locale: AppLocale,
	scope: ConnectorScope,
	email: string,
	workspace: string,
): Promise<boolean> {
	const messages = trayCatalogs[locale];
	const name = workspace.replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 100);
	const result = await dialog.showMessageBox(parent, {
		type: "question",
		message: messages["settings.connectors.cloud.use"].replace("{{workspace}}", () => name),
		detail: [email, scope.baseUrl, scope.orgId, "", messages["settings.connectors.cloud.useBody"]].join("\n"),
		buttons: [messages["confirm.cancel"], messages["confirm.confirm"]],
		defaultId: 0,
		cancelId: 0,
		noLink: true,
	});
	return result.response === 1;
}

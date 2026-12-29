import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import { CloudGitHubConnectCard, type CloudGitHubAppConnection } from "./CloudProjectSetup";

// While GitHub is open in the browser, the hint mentions the OAuth App's
// second approval only when the control plane offers it (reports `upstream`).
function connection(upstreamOffered: boolean): CloudGitHubAppConnection {
	return { busy: true, upstreamOffered, connect: () => undefined } as unknown as CloudGitHubAppConnection;
}

describe("Connect GitHub hint", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
	});

	it("mentions the upstream pull request approval when the control plane offers it", () => {
		render(<CloudGitHubConnectCard connection={connection(true)} disabled={false} />);
		expect(screen.getByText(/GitHub may then ask to let AO open pull requests/)).toBeInTheDocument();
	});

	it("does not when it doesn't", () => {
		render(<CloudGitHubConnectCard connection={connection(false)} disabled={false} />);
		expect(screen.getByText("Install the app on your repositories in the browser, then return here.")).toBeInTheDocument();
		expect(screen.queryByText(/GitHub may then ask/)).not.toBeInTheDocument();
	});
});

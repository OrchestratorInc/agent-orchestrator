import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { appI18n } from "../../src/renderer/i18n";
import { aoBridge } from "../../src/renderer/lib/bridge";
import { ChatImageSourceProvider } from "../../src/renderer/components/chat/chat-image-source";
import { ChatLinkProvider } from "../../src/renderer/components/chat/ChatMarkdown";
import { RenderFrame } from "../../src/renderer/components/chat/RenderFrame";
import { TooltipProvider } from "../../src/renderer/components/ui/tooltip";
import "../../src/renderer/styles.css";

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(["settings"], { cloudEnabled: true, cloudControlPlaneUrl: "https://cloud.example.test" });
const calls: string[] = [];
Object.assign(window, { renderCalls: calls });
aoBridge.cloud.getSession = async () => ({
	authProvider: "local", user: { id: "reader", email: "reader@example.test", displayName: "Reader" }, storedAt: new Date().toISOString(),
});
const path = "/api/cloud/v1/orgs/org/sessions/chat/renders/sample";
aoBridge.cloudCp.request = async (request) => {
	calls.push(`${request.method} ${request.path} ${request.account}`);
	if (request.path !== path || request.method !== "GET") throw new Error("Unexpected request");
	return { status: 200, headers: {}, body: `<!doctype html><button onclick="this.textContent='Selected'">Select</button>
		<script>
			document.body.dataset.origin = window.origin;
			try { void parent.document } catch { document.body.dataset.parent = "blocked" }
			try { void localStorage } catch { document.body.dataset.storage = "blocked" }
		</script>` };
};

createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<I18nextProvider i18n={appI18n}><TooltipProvider>
			<ChatImageSourceProvider sessionId="chat" cloud={{ orgId: "org" }}>
				<ChatLinkProvider onLinkOpen={() => calls.push("open")}>
					<RenderFrame render={{ id: "sample", path, title: "Private chart", height: 240 }} />
				</ChatLinkProvider>
			</ChatImageSourceProvider>
		</TooltipProvider></I18nextProvider>
	</QueryClientProvider>,
);

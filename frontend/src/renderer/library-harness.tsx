import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import "./styles.css";
import { appI18n } from "./i18n";
import { ArtifactGalleryCard } from "./components/ArtifactGalleryCard";

const daemonPort = new URLSearchParams(location.search).get("daemonPort") ?? "43177";
const sourceUrl = "http://ao-preview-artifact.fixture.localhost:3001/reports/q4.html?raw=true";
const proxyUrl = `http://127.0.0.1:${daemonPort}/session-1?u=${encodeURIComponent(sourceUrl)}`;
const row = {
	path: "reports/q4.html",
	name: "q4.html",
	kind: "html" as const,
	updatedAt: "2026-12-27T12:00:00Z",
	sessionId: "session-1",
	sessionTitle: "Fixture remote session",
	hostId: "fixture-host",
	projectId: "fixture-project",
	rawUrl: proxyUrl,
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<I18nextProvider i18n={appI18n}>
			<QueryClientProvider client={client}>
				<main style={{ background: "#191724", color: "#e0def4", minHeight: "100vh", padding: 32, fontFamily: "sans-serif" }}>
					<h1 style={{ fontSize: 18 }}>Synthetic remote artifact fixture</h1>
					<p style={{ fontSize: 13, color: "#908caa" }}>Loopback proxy URL emitted by previewUrls · hostId fixture-host</p>
					<ul style={{ display: "grid", gridTemplateColumns: "320px", listStyle: "none", margin: 0, padding: 0 }}>
						<ArtifactGalleryCard row={row} context="Fixture remote project" onPreview={() => undefined} actions={null} />
					</ul>
				</main>
			</QueryClientProvider>
		</I18nextProvider>
	</StrictMode>,
);

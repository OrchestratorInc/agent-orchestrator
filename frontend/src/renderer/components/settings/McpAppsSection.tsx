import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, KeyRound, Link2, Loader2, Plug } from "@/components/app-icons";
import type { components } from "../../../api/schema";
import { apiErrorException } from "../../lib/api-error-exception";
import { apiClient, apiErrorMessage, getApiBaseUrl } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { usesPreviewWorkspaceData } from "../../lib/preview-mode";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

type McpApp = components["schemas"]["MCPApp"];
type PairingCode = components["schemas"]["MCPPairingCodeResponse"];

export const mcpAppsQueryKey = ["mcp-apps"] as const;

/** The name `claude mcp add` gives the server; matches `ao mcp url`. */
const MCP_SERVER_NAME = "orchestrator";

let previewApps: McpApp[] = [
	{ id: "g_preview", name: "Claude Code", access: "full", connectedAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() },
];

async function fetchApps(): Promise<McpApp[]> {
	if (usesPreviewWorkspaceData) return previewApps;
	const { data, error } = await apiClient.GET("/api/v1/mcp/apps");
	if (error || !data) throw new Error(apiErrorMessage(error));
	return data.apps;
}

/**
 * The local MCP address. OAuth clients accept plain http only for localhost,
 * so the daemon's 127.0.0.1 address is shown under that name.
 */
export function mcpAddress(apiBaseUrl: string): string {
	let port = "3001";
	try {
		if (apiBaseUrl) port = new URL(apiBaseUrl).port || port;
	} catch {
		// Keep the default port.
	}
	return `http://localhost:${port}/api/v1/mcp`;
}

export function claudeAddCommand(address: string): string {
	return `claude mcp add --transport http --scope user ${MCP_SERVER_NAME} ${address}`;
}

function formatTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

// McpAppsSection lets MCP clients on this computer, such as Claude Code, use
// Orchestrator's tools (ADR 0008): how to connect, a one-time approval code,
// and the approved apps with a revoke action.
export function McpAppsSection({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [copied, setCopied] = useState(false);
	const [code, setCode] = useState<PairingCode | null>(null);
	const [revoking, setRevoking] = useState<McpApp | null>(null);
	const address = mcpAddress(getApiBaseUrl());

	const apps = useQuery({ queryKey: mcpAppsQueryKey, queryFn: fetchApps, refetchInterval: 5000 });

	const issueCode = useMutation({
		mutationFn: async (): Promise<PairingCode> => {
			if (usesPreviewWorkspaceData) return { code: "Ab3dEf9h", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
			const { data, error } = await apiClient.POST("/api/v1/mcp/pairing-code");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		onSuccess: setCode,
	});

	const revoke = useMutation({
		mutationFn: async (id: string) => {
			if (usesPreviewWorkspaceData) {
				previewApps = previewApps.filter((app) => app.id !== id);
				return;
			}
			const { error } = await apiClient.DELETE("/api/v1/mcp/apps/{id}", { params: { path: { id } } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: () => {
			setRevoking(null);
			void queryClient.invalidateQueries({ queryKey: mcpAppsQueryKey });
		},
	});

	const copyCommand = () => {
		void aoBridge.clipboard
			.writeText(claudeAddCommand(address))
			.then(() => setCopied(true))
			.catch(() => undefined);
	};

	const list = apps.data ?? [];
	const codeError = issueCode.error instanceof Error ? issueCode.error.message : null;

	return (
		<>
			<SettingsSection title={t("settings.mcp")} description={t("settings.mcp.description")} sectionId="mcp" titleHidden={titleHidden} grouped>
				<SettingsRow icon={Link2} label={t("settings.mcp.address")} description={<span className="font-mono select-text">{address}</span>}>
					<Button type="button" variant="secondary" onClick={copyCommand}>
						{copied ? <Check className="size-4" /> : <Copy className="size-4" />}
						{copied ? t("settings.mcp.copied") : t("settings.mcp.copyCommand")}
					</Button>
				</SettingsRow>
				<SettingsRow
					icon={KeyRound}
					label={t("settings.mcp.approvalCode")}
					description={
						code ? (
							<span>
								<span className="font-mono text-settings-label select-text" data-testid="mcp-approval-code">
									{code.code}
								</span>{" "}
								· {t("settings.mcp.codeExpires", { time: new Date(code.expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" }) })}
							</span>
						) : (
							t("settings.mcp.approvalCodeDescription")
						)
					}
				>
					<Button type="button" variant="secondary" disabled={issueCode.isPending} onClick={() => issueCode.mutate()}>
						{issueCode.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
						{code ? t("settings.mcp.newCode") : t("settings.mcp.getCode")}
					</Button>
				</SettingsRow>
				{codeError ? <div className="settings-row-bar text-caption text-error">{codeError}</div> : null}
			</SettingsSection>

			<SettingsSection title={t("settings.mcp.apps")} grouped>
				{apps.isLoading ? (
					<div className="settings-row-bar text-caption text-settings-muted">
						<span className="flex items-center gap-2">
							<Loader2 className="size-3 animate-spin" /> {t("settings.mcp.loading")}
						</span>
					</div>
				) : apps.error && list.length === 0 ? (
					<div className="settings-row-bar text-caption text-error">{(apps.error as Error).message}</div>
				) : list.length === 0 ? (
					<div className="settings-row-bar text-caption text-settings-muted">{t("settings.mcp.empty")}</div>
				) : (
					<div role="list" className="divide-y divide-border">
						{list.map((app) => (
							<SettingsRow
								key={app.id}
								role="listitem"
								icon={Plug}
								label={app.name}
								description={t("settings.mcp.appDetail", {
									access: app.access === "full" ? t("settings.mcp.accessFull") : t("settings.mcp.accessRead"),
									time: formatTime(app.lastUsedAt),
								})}
							>
								<Button
									type="button"
									variant="destructive-ghost"
									aria-label={t("settings.mcp.revokeAria", { name: app.name })}
									onClick={() => {
										revoke.reset();
										setRevoking(app);
									}}
								>
									{t("settings.mcp.revoke")}
								</Button>
							</SettingsRow>
						))}
					</div>
				)}
			</SettingsSection>

			<ConfirmDialog
				open={revoking !== null}
				title={t("settings.mcp.revokeTitle", { name: revoking?.name ?? "" })}
				description={t("settings.mcp.revokeDescription")}
				confirmLabel={t("settings.mcp.revoke")}
				destructive
				busy={revoke.isPending}
				error={revoke.error instanceof Error ? revoke.error.message : null}
				onOpenChange={(open) => {
					if (!open) setRevoking(null);
				}}
				onConfirm={() => {
					if (revoking) revoke.mutate(revoking.id);
				}}
			/>
		</>
	);
}

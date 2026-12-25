import { useEffect, useId, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { type CombinePair, useCombineOffered, useCombineOrchestrators, useCombinePair } from "../hooks/useCombineOrchestrators";
import { apiErrorMessage } from "../lib/api-client";
import { formatRelativeTime } from "../lib/usage-format";
import { useUiStore } from "../stores/ui-store";
import { newestActiveOrchestrator, sessionLastMessageTimestamp, type WorkspaceSummary } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";
import { projectBotTarget } from "./projectbots/ProjectBotsSidebar";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group";

const noticeKey = (pair: CombinePair) => `combine:${pair.key}`;

/**
 * Says once, on an orchestrator's page, that the same project also has one in
 * its other place, and offers to make them one. Never done on its own.
 */
export function CombineOffer({ project }: { project: WorkspaceSummary | undefined }) {
	const { t } = useTranslation();
	const pair = useCombinePair(project);
	const { offered, note, open, show } = useCombineOffered();
	const navigate = useNavigate();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const asked = !pair || offered.includes(pair.key);
	useEffect(() => {
		if (!pair || asked) return;
		note(pair.key);
		showGlobalToast(t("combine.offerTitle", { name: pair.computer.name }), t("combine.offerBody"), {
			tone: "info", dismissible: true, durationMs: 0, dedupeKey: noticeKey(pair),
			action: {
				label: t("combine.open"),
				run: () => {
					show(pair.key);
					void navigate(projectBotTarget(pair.computer));
				},
			},
		});
	}, [asked, navigate, note, pair, show, showGlobalToast, t]);
	return pair && open === pair.key ? <CombineDialog pair={pair} onClose={() => show(undefined)} /> : null;
}

export function CombineDialog({ pair, onClose }: { pair: CombinePair; onClose: () => void }) {
	const { t } = useTranslation();
	const notice = noticeKey(pair);
	useEffect(() => {
		// The orchestrator's panel opens this too, and the notice has then been answered.
		const { globalToasts, dismissGlobalToast } = useUiStore.getState();
		for (const toast of globalToasts) if (toast.dedupeKey === notice) dismissGlobalToast(toast.nonce);
	}, [notice]);
	const navigate = useNavigate();
	const combine = useCombineOrchestrators();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	// The one used last is the likelier to go on.
	const [keep, setKeep] = useState<"computer" | "cloud">(() => lastUsed(pair.cloud) > lastUsed(pair.computer) ? "cloud" : "computer");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const run = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await combine(pair, keep);
			onClose();
			void navigate({ ...projectBotTarget(pair[keep]), replace: true });
			showGlobalToast(t("combine.done"), undefined, { tone: "success" });
		} catch (failure) {
			setError(apiErrorMessage(failure, t("combine.failed")));
			setBusy(false);
		}
	};
	return (
		<ConfirmDialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={t("combine.title")}
			description={t("combine.body")}
			confirmLabel={t("combine.confirm")}
			busy={busy}
			busyLabel={t("combine.busy")}
			error={error}
			onConfirm={() => void run()}
		>
			<RadioGroup value={keep} onValueChange={(value) => setKeep(value === "cloud" ? "cloud" : "computer")} disabled={busy} aria-label={t("combine.which")} className="gap-1">
				<p className="text-xs font-medium text-settings-muted">{t("combine.which")}</p>
				<Choice value="computer" project={pair.computer} place={t("remote.thisComputer")} />
				<Choice value="cloud" project={pair.cloud} place={t("shell.cloudProjectBadge")} />
			</RadioGroup>
		</ConfirmDialog>
	);
}

function lastUsed(project: WorkspaceSummary): number {
	const orchestrator = newestActiveOrchestrator(project.sessions);
	return orchestrator ? sessionLastMessageTimestamp(orchestrator) : 0;
}

function Choice({ value, project, place }: { value: string; project: WorkspaceSummary; place: string }) {
	const id = useId();
	const { i18n } = useTranslation();
	const at = lastUsed(project);
	return (
		<label htmlFor={id} className="flex min-h-10 items-center gap-2.5 rounded-md px-2 hover:bg-interactive-hover">
			<RadioGroupItem id={id} value={value} />
			<span className="min-w-0 flex-1 truncate text-sm text-foreground">{project.identity?.name || project.name}</span>
			<span className="shrink-0 text-xs text-muted-foreground">{at ? `${place} · ${formatRelativeTime(new Date(at).toISOString(), new Date(), i18n.language)}` : place}</span>
		</label>
	);
}

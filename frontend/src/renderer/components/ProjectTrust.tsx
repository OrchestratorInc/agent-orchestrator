import { ProjectSettingsSection } from "@aoagents/product-ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { readProjectTrust, reviewProjectTrust, saveProjectTrust, useTrustReview } from "../lib/project-trust";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingsRow } from "./settings/SettingsRow";
import { Button } from "./ui/button";

type Project = components["schemas"]["Project"];

export function ProjectTrustSettings({ project }: { project: Project }) {
	const { t } = useTranslation();
	const saved = project.config?.projectTrust;
	const { data, isLoading } = useQuery({
		queryKey: ["project-trust", project.id, project.path, project.configRevision],
		queryFn: () => readProjectTrust(project),
		enabled: !!saved,
		retry: false,
	});
	const trusted = !!saved && data?.digest === saved;
	const stale = !!saved && !trusted && !isLoading;
	return <ProjectSettingsSection title={t("projectTrust.title")} grouped>
		<SettingsRow label={t(trusted ? "projectTrust.trusted" : "projectTrust.access")}
			description={t(stale ? "projectTrust.changed" : trusted ? "projectTrust.enabled" : "projectTrust.description")}>
			{!trusted && <Button type="button" variant="quiet" size="sm" disabled={isLoading}
				onClick={() => void reviewProjectTrust(project, "grant")}>{t("projectTrust.grant")}</Button>}
			{(saved || project.config?.claudeTrust) && <Button type="button" variant="quiet" size="sm"
				onClick={() => void reviewProjectTrust(project, "revoke")}>{t("projectTrust.revoke")}</Button>}
		</SettingsRow>
	</ProjectSettingsSection>;
}

export function ProjectTrustDialog() {
	const review = useTrustReview();
	return review ? <TrustPrompt key={review.project.id} review={review} /> : null;
}

function TrustPrompt({ review }: { review: NonNullable<ReturnType<typeof useTrustReview.getState>> }) {
	const { t } = useTranslation();
	const client = useQueryClient();
	const { project, action, done } = review;
	const revoke = action === "revoke";
	const snapshot = useQuery({
		queryKey: ["review-project-trust", project.id, project.path],
		queryFn: () => readProjectTrust(project),
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	const save = useMutation({
		mutationFn: (state: NonNullable<typeof snapshot.data>) => saveProjectTrust(state, revoke),
		onSuccess: () => {
			for (const key of ["project", "project-config", "project-trust"]) {
				void client.invalidateQueries({ queryKey: [key, project.id] });
			}
			done();
		},
	});
	return <ConfirmDialog open initialFocus="cancel" busy={save.isPending}
		title={t(revoke ? "projectTrust.revokeTitle" : "projectTrust.question")}
		description={<>
			<p className="mb-2 break-all text-foreground" dir="ltr">{JSON.stringify(project.path).replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16))}</p>
			<p>{t(revoke ? "projectTrust.revokeWarning" : "projectTrust.warning")}</p>
		</>}
		cancelLabel={action === "import" ? t("projectTrust.skip") : undefined}
		confirmLabel={t(revoke ? "projectTrust.revoke" : "projectTrust.grant")}
		confirmDisabled={!snapshot.data || snapshot.isFetching || (!revoke && !snapshot.data.digest) || save.isError}
		error={save.error?.message ?? snapshot.error?.message ?? (snapshot.data && !revoke && !snapshot.data.digest ? t("projectTrust.unavailable") : null)}
		onConfirm={() => { if (snapshot.data) save.mutate(snapshot.data); }}
		onOpenChange={(open) => { if (!open) done(); }}
	/>;
}

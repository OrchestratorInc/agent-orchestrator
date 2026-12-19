import { Eye, EyeOff, Plus, Trash2 } from "@/components/app-icons";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { ORG_SECRETS_FEATURE } from "../lib/cloud-offering";
import { useUiStore } from "../stores/ui-store";
import { orgSecretsQueryKey, SecretValueField } from "./settings/OrgSecretsSection";
import type { EnvironmentRow } from "./TaskComposer";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";

/**
 * A Cloud standalone session's environment, from the composer's "+" menu: the
 * organization's secrets it receives (names only, kept in Settings), and
 * secrets given for this session alone, which win over a secret of the same name.
 */
export function NewChatEnvironmentDialog({ open, onOpenChange, rows, onChange, invalidRow, invalidValue }: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	rows: EnvironmentRow[];
	onChange: (rows: EnvironmentRow[]) => void;
	invalidRow?: number;
	/** The invalid row's value, not its name, is the problem. */
	invalidValue?: boolean;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const orgId = useCloudOrg().org?.id ?? "";
	const orgSecretsOffered = useCloudOffering().features.includes(ORG_SECRETS_FEATURE);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const [shown, setShown] = useState<Set<number>>(() => new Set());
	// Reveals belong to rows by index: an emptied draft (a start, another org) starts masked.
	useEffect(() => { if (rows.length === 0) setShown(new Set()); }, [rows.length]);
	const orgSecrets = useQuery({
		queryKey: [...orgSecretsQueryKey, baseUrl, userId, orgId],
		enabled: open && orgSecretsOffered && ready && orgId !== "",
		queryFn: ({ signal }) => client.listOrgSecrets(orgId, { signal }),
	});
	const update = (index: number, row: Partial<EnvironmentRow>) => onChange(rows.map((item, i) => i === index ? { ...item, ...row } : item));
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent showCloseButton={false} className="max-h-11/12">
				<DialogHeader>
					<DialogTitle>{t("newTask.environment")}</DialogTitle>
					<DialogDescription>{t("newTask.environmentDescription")}</DialogDescription>
				</DialogHeader>
				<div className="-mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto px-1">
					{orgSecretsOffered ? (
						<section aria-labelledby="new-chat-org-secrets" className="flex flex-col gap-2">
							<div className="flex items-center justify-between gap-2">
								<h3 id="new-chat-org-secrets" className="text-sm font-medium text-foreground">{t("newTask.environmentOrgSecrets")}</h3>
								{orgSecrets.data?.editable ? (
									<Button type="button" variant="quiet" size="sm" onClick={() => { onOpenChange(false); openGlobalSettings("orgSecrets"); }}>
										{t("newTask.environmentEdit")}
									</Button>
								) : null}
							</div>
							{orgSecrets.isPending ? (
								<p className="text-xs text-muted-foreground">{t("common.loading")}</p>
							) : orgSecrets.isError ? (
								<p role="alert" className="text-xs text-error">{t("settings.orgSecrets.loadFailed")}</p>
							) : orgSecrets.data.secrets.length === 0 ? (
								<p className="text-xs text-muted-foreground">{t("newTask.environmentOrgSecretsEmpty")}</p>
							) : (
								<ul aria-label={t("newTask.environmentOrgSecrets")} className="flex flex-wrap gap-1.5 opacity-60">
									{orgSecrets.data.secrets.map((secret) => (
										<li key={secret.name} className="rounded-md bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">{secret.name}</li>
									))}
								</ul>
							)}
						</section>
					) : null}
					<section aria-labelledby="new-chat-chat-secrets" className="flex flex-col gap-2">
						<div className="flex items-center justify-between gap-2">
							<h3 id="new-chat-chat-secrets" className="text-sm font-medium text-foreground">{t("newTask.environmentChatSecrets")}</h3>
							<Button type="button" variant="quiet" size="sm" onClick={() => onChange([...rows, { name: "", value: "" }])}>
								<Plus aria-hidden="true" className="size-icon-sm" />
								{t("newTask.environmentAdd")}
							</Button>
						</div>
						<p className="text-xs text-muted-foreground">{t("newTask.environmentChatSecretsHint")}</p>
						{rows.map((row, index) => (
							<div key={index} className="flex items-start gap-2">
								<Input aria-label={`${t("settings.orgSecrets.name")} ${index + 1}`} autoComplete="off" spellCheck={false} placeholder={t("settings.orgSecrets.name")}
									value={row.name} onChange={(event) => update(index, { name: event.target.value })} />
								<SecretValueField aria-label={`${t("settings.orgSecrets.value")} ${index + 1}`} placeholder={t("settings.orgSecrets.value")}
									revealed={shown.has(index)} value={row.value} onChange={(value) => update(index, { value })} />
								<Button type="button" variant="quiet" size="icon-sm" className="shrink-0"
									aria-label={shown.has(index) ? t("settings.project.hideVariable") : t("settings.project.showVariable")}
									onClick={() => setShown((current) => { const next = new Set(current); if (!next.delete(index)) next.add(index); return next; })}>
									{shown.has(index) ? <EyeOff aria-hidden="true" className="size-icon-sm" /> : <Eye aria-hidden="true" className="size-icon-sm" />}
								</Button>
								<Button type="button" variant="destructive-ghost" size="icon-sm" className="shrink-0"
									aria-label={t("newTask.environmentRemove", { name: row.name || index + 1 })}
									onClick={() => { setShown(new Set()); onChange(rows.filter((_, i) => i !== index)); }}>
									<Trash2 aria-hidden="true" className="size-icon-sm" />
								</Button>
							</div>
						))}
						{invalidRow ? <p role="alert" className="text-xs text-error">{t(invalidValue ? "newTask.environmentInvalidValue" : "newTask.environmentInvalid", { line: invalidRow })}</p> : null}
					</section>
				</div>
				<DialogFooter>
					<DialogClose asChild>
						<Button type="button" variant="primary">{t("common.close")}</Button>
					</DialogClose>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

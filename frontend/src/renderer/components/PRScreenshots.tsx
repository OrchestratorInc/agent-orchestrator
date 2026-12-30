import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { PRScreenshotSelection } from "../../shared/cloud-share";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { cloudPRDetailsQueryKey } from "../hooks/useCloudPRDetails";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { aoBridge } from "../lib/bridge";
import type { CloudCpClient, CloudCpSessionArtifact } from "../lib/cloud-cp";
import { ConfirmDialog } from "./ConfirmDialog";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
	Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
	settingsDialogBodyClass, settingsDialogContentClass, settingsDialogFooterClass, settingsDialogHeaderClass,
} from "./ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

type Target = { orgId: string; sessionId: string; pr: Pick<SessionPRSummary, "number" | "url" | "state"> };
type ReviewProps = Target & { client: CloudCpClient; baseUrl: string; userId: string };

export function PRScreenshots(props: Target) {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const { features } = useCloudOffering(true, props.orgId);
	if (!ready || !features.includes("pr-screenshots")) return null;
	return <ScreenshotReview key={JSON.stringify([baseUrl, userId, props.sessionId, props.pr.url])} {...props} client={client} baseUrl={baseUrl} userId={userId} />;
}

export function ScreenshotReview(props: ReviewProps) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
			<DialogTrigger asChild>
				<Button type="button" size="sm" variant="secondary">{t("pr.shots.title")}</Button>
			</DialogTrigger>
			{open && <ScreenshotDialog {...props} close={() => setOpen(false)} busy={busy} setBusy={setBusy} />}
		</Dialog>
	);
}

function ScreenshotDialog({ orgId, sessionId, pr, client, baseUrl, userId, close, busy, setBusy }: ReviewProps & {
	close: () => void; busy: boolean; setBusy: (busy: boolean) => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<PRScreenshotSelection[]>([]);
	const [limit, setLimit] = useState(4);
	const [revoke, setRevoke] = useState<{ id: string; name: string }>();
	const editing = pr.state === "open" || pr.state === "draft";
	const key = ["pr-screenshots", baseUrl, orgId, sessionId, pr.url, userId] as const;
	const links = useQuery({
		queryKey: [...key, "links"], gcTime: 0, retry: false,
		queryFn: ({ signal }) => client.listPRScreenshots(orgId, sessionId, pr.number, pr.url, { signal }),
	});
	const list = useQuery({
		queryKey: [...key, "artifacts"], gcTime: 0, staleTime: Infinity, retry: false, enabled: editing,
		queryFn: async ({ signal }) => (await client.listSessionArtifacts(orgId, sessionId, { signal })).artifacts.filter(
			(file) => file.registered && /\.(png|jpe?g)$/i.test(file.path) && file.size <= 8 * 1024 * 1024,
		).sort((a, b) => Number(/before/i.test(b.name)) - Number(/before/i.test(a.name))),
	});
	const publish = useMutation({
		retry: false,
		mutationFn: () => aoBridge.cloudShare.publishPRScreenshots({ orgId, sessionId, number: pr.number, prUrl: pr.url, public: true, images: selected }),
		onSuccess: () => {
			setSelected([]);
			void queryClient.invalidateQueries({ queryKey: cloudPRDetailsQueryKey(orgId, sessionId) });
		},
		onSettled: () => { setBusy(false); void links.refetch(); },
	});
	const unpublish = useMutation({
		mutationFn: (id: string) => aoBridge.cloudShare.unpublish(baseUrl, id),
		onSuccess: () => {
			setRevoke(undefined);
			setSelected([]);
			publish.reset();
			void links.refetch();
		},
	});
	const failed = links.error || list.error || publish.error;
	const files = list.data ?? [];
	return (
		// oxlint-disable-next-line shadcn/require-static-classes -- reuse the fixed settings dialog layout from ui/dialog
		<DialogContent showCloseButton={false} className={settingsDialogContentClass}>
			{/* oxlint-disable-next-line shadcn/require-static-classes -- reuse the matching fixed header from ui/dialog */}
			<DialogHeader className={settingsDialogHeaderClass}>
				<DialogTitle>{t("pr.shots.title")}</DialogTitle>
				<DialogDescription className="break-all">{pr.url}</DialogDescription>
			</DialogHeader>
			<div className={settingsDialogBodyClass}>
				{links.data?.links.map((link) => (
					<div key={link.id} className="flex items-center justify-between gap-2 text-control">
						{link.name}
						<Button variant="secondary" size="sm" disabled={busy} onClick={() => { unpublish.reset(); setRevoke(link); }}>{t("artifacts.share.unpublish")}</Button>
					</div>
				))}
				{links.isLoading || list.isLoading ? <p role="status">{t("common.loading")}</p> : null}
				{editing && !publish.isSuccess && files.slice(0, limit).map((file) => (
					<ScreenshotRow key={file.path} {...{ file, client, orgId, sessionId, pr, baseUrl, userId }}
						selected={selected.find((item) => item.path === file.path)}
						disabled={busy || (selected.length >= 4 && !selected.some((item) => item.path === file.path))}
						change={(item) => setSelected((old) => [...old.filter((s) => s.path !== file.path), ...(item ? [item] : [])])} />
				))}
				{!publish.isSuccess && files.length > limit && <Button variant="secondary" onClick={() => setLimit(limit + 4)}>{t("inspector.showMore")}</Button>}
				{!failed && !list.isLoading && !links.isLoading && !files.length && !links.data?.links.length && <p className="text-control">{t("pr.shots.empty")}</p>}
				{publish.isSuccess && <p role="status" className="text-control text-success">{t("pr.shots.done")}</p>}
			</div>
			<div className={settingsDialogFooterClass}>
				{failed && <p role="alert" className="w-full text-control text-destructive">{failed.message}</p>}
				{editing && !publish.isSuccess && files.length > 0 && <p className="w-full text-control text-warning">{t("pr.shots.warning")}</p>}
				<Button variant="secondary" disabled={busy} onClick={close}>{editing && !publish.isSuccess ? t("confirm.cancel") : t("common.close")}</Button>
				{editing && !publish.isSuccess && files.length > 0 && (
					<Button loading={busy} loadingLabel={t("artifacts.share.publishing")} disabled={!selected.length || !links.data || busy}
						onClick={() => { setBusy(true); publish.mutate(); }}>{t("pr.shots.publish", { total: selected.length })}</Button>
				)}
			</div>
			<ConfirmDialog open={Boolean(revoke)} title={t("artifacts.share.unpublishTitle")} destructive initialFocus="cancel"
				description={revoke?.name} confirmLabel={t("artifacts.share.unpublish")} busy={unpublish.isPending}
				error={unpublish.error?.message} onOpenChange={(next) => { if (!next) setRevoke(undefined); }}
				onConfirm={() => { if (revoke) unpublish.mutate(revoke.id); }} />
		</DialogContent>
	);
}

function ScreenshotRow({ file, orgId, sessionId, pr, baseUrl, userId, client, selected, disabled, change }: ReviewProps & {
	file: CloudCpSessionArtifact; selected?: PRScreenshotSelection; disabled: boolean; change: (item?: PRScreenshotSelection) => void;
}) {
	const { t } = useTranslation();
	const { path, sha256 } = file;
	const [loaded, setLoaded] = useState(false);
	const [zoom, setZoom] = useState(false);
	const [position, setPosition] = useState<PRScreenshotSelection["position"]>(
		/before/i.test(file.name) ? "Before" : /after/i.test(file.name) ? "After" : "Screenshot",
	);
	const { data, error } = useQuery({
		queryKey: ["pr-screenshot", baseUrl, userId, orgId, sessionId, pr.url, path, sha256], gcTime: 0, staleTime: Infinity, retry: false,
		queryFn: ({ signal }) => client.previewPRScreenshot(orgId, sessionId, pr.number, { prUrl: pr.url, path, sha256 }, { signal }),
	});
	return (
		<div className="flex shrink-0 flex-col gap-2">
			<div className="flex items-center gap-2">
				<label className="flex min-w-0 flex-1 items-center gap-2 break-all text-control">
					<Checkbox checked={!!selected} disabled={!loaded || disabled} onCheckedChange={(checked) => change(checked && data
						? { path, sha256, preview: data.preview, expires: data.expires, position } : undefined)} />
					<bdi>{path}</bdi>
				</label>
				<Select value={position} disabled={disabled} onValueChange={(value: PRScreenshotSelection["position"]) => {
					setPosition(value);
					if (selected) change({ ...selected, position: value });
				}}>
					<SelectTrigger size="sm" aria-label={t("pr.shots.position", { path })}><SelectValue /></SelectTrigger>
					<SelectContent>
						<SelectItem value="Before">{t("files.imageBefore")}</SelectItem>
						<SelectItem value="After">{t("files.imageAfter")}</SelectItem>
						<SelectItem value="Screenshot">{t("pr.shots.other")}</SelectItem>
					</SelectContent>
				</Select>
			</div>
			{data ? (
				<div className="overflow-auto rounded-md">
					<Button variant="ghost" size="none" aria-pressed={zoom} aria-label={t("pr.shots.zoom", { path })} onClick={() => setZoom(!zoom)}>
						<img alt={path} className={zoom ? "max-w-none" : "max-h-52 max-w-full object-contain"} src={`data:image/png;base64,${data.png}`} onLoad={() => setLoaded(true)} />
					</Button>
				</div>
			) : <p role="status" className="text-xs text-muted-foreground">{error?.message ?? t("common.loading")}</p>}
		</div>
	);
}

import { LoaderCircle } from "@/components/app-icons";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AoBridge } from "../../preload";
import type { BrowserImportSource } from "../../shared/browser-profile-import";
import { aoBridge } from "../lib/bridge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";

type Bridge = Partial<AoBridge>;
type Prepared = Awaited<ReturnType<AoBridge["cloud"]["prepareBrowserSignins"]>>;

export function bridgeErrorMessage(reason: unknown): string {
	const raw = reason instanceof Error ? reason.message : String(reason);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, "").trim();
}

function profileChoices(sources: BrowserImportSource[]): Array<{ key: string; sourceId: string; profileId: string; label: string }> {
	return sources
		.filter((source) => !source.profilesDeferred && source.cookieSupport !== "unsupported")
		.flatMap((source) => source.profiles.map((profile) => ({
			key: `${source.id}:${profile.id}`,
			sourceId: source.id,
			profileId: profile.id,
			label: `${source.name} · ${profile.name}`,
		})));
}

export function CloudSigninsDialog({
	open,
	onOpenChange,
	orgId,
	projectId,
	onSent,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	orgId: string;
	projectId: string;
	onSent: (sites: number, failed: number) => void;
}) {
	const { t } = useTranslation();
	const bridge = aoBridge as Bridge;
	const [choices, setChoices] = useState<ReturnType<typeof profileChoices>>([]);
	const [choice, setChoice] = useState("");
	const [busy, setBusy] = useState<"" | "discover" | "read" | "send">("");
	const [error, setError] = useState("");
	const [read, setRead] = useState<Prepared | null>(null);
	const [unticked, setUnticked] = useState<Set<string>>(new Set());
	const [query, setQuery] = useState("");

	useEffect(() => {
		if (!open) return;
		setRead(null);
		setUnticked(new Set());
		setQuery("");
		setError("");
		setBusy("discover");
		const profiles = bridge.browserProfiles;
		void (profiles?.discoverImportSources() ?? Promise.resolve({ sources: [] })).then(
			async (discovery) => {
				const sources = await Promise.all(discovery.sources.map(async (source) => source.profilesDeferred && profiles
					? (await profiles.discoverImportSources({ sourceId: source.id }).catch(() => null))?.sources.find((found) => found.id === source.id) ?? source
					: source));
				const found = profileChoices(sources);
				setChoices(found);
				setChoice(found[0]?.key ?? "");
				if (found.length === 0) setError(t("browser.signins.noSource"));
			},
			(reason) => setError(bridgeErrorMessage(reason)),
		).finally(() => setBusy(""));
		return () => void bridge.cloud?.discardBrowserSignins();
	}, [bridge, open, t]);

	const shown = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return (read?.sites ?? []).filter((site) => !needle || site.site.includes(needle));
	}, [query, read]);
	const ticked = (read?.sites ?? []).filter((site) => !unticked.has(site.site));

	async function readSignins(): Promise<void> {
		const picked = choices.find((candidate) => candidate.key === choice);
		if (!picked || !bridge.cloud) return;
		setBusy("read");
		setError("");
		try {
			setRead(await bridge.cloud.prepareBrowserSignins({ sourceId: picked.sourceId, profileIds: [picked.profileId] }));
			setUnticked(new Set());
		} catch (reason) {
			setError(bridgeErrorMessage(reason));
		} finally {
			setBusy("");
		}
	}

	async function send(): Promise<void> {
		if (!read || !bridge.cloud) return;
		setBusy("send");
		setError("");
		try {
			const saved = await bridge.cloud.sendBrowserSignins({ token: read.token, sites: ticked.map((site) => site.site), orgId, projectId });
			onOpenChange(false);
			onSent(saved.sites, saved.failed);
		} catch (reason) {
			setError(bridgeErrorMessage(reason));
		} finally {
			setBusy("");
		}
	}

	function toggle(site: string, on: boolean): void {
		setUnticked((current) => {
			const next = new Set(current);
			if (on) next.delete(site);
			else next.add(site);
			return next;
		});
	}

	return (
		<Dialog open={open} onOpenChange={(next) => busy !== "send" && onOpenChange(next)}>
			<DialogContent className={settingsDialogContentClass} showCloseButton={false}>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle className="settings-dialog-title">{t("browser.signins.title")}</DialogTitle>
					<DialogDescription>{t("browser.signins.description")}</DialogDescription>
				</div>
				<div className={settingsDialogBodyClass}>
					{error ? <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive" role="alert">{error}</p> : null}
					<div className="flex items-end gap-2">
						<label className="flex flex-1 flex-col gap-1.5 text-sm font-semibold">
							{t("browser.signins.from")}
							<Select disabled={busy !== "" || choices.length === 0} onValueChange={(value) => { setChoice(value); setRead(null); }} value={choice}>
								<SelectTrigger><SelectValue /></SelectTrigger>
								<SelectContent>
									{choices.map((candidate) => <SelectItem key={candidate.key} value={candidate.key}>{candidate.label}</SelectItem>)}
								</SelectContent>
							</Select>
						</label>
						<Button disabled={busy !== "" || !choice} onClick={() => void readSignins()} type="button" variant="secondary">
							{busy === "read" ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
							{t("browser.signins.read")}
						</Button>
					</div>
					{read ? (
						<div className="flex min-h-0 flex-col gap-2">
							<div className="flex items-center gap-2">
								<Input aria-label={t("browser.signins.search", { count: read.sites.length })} className="flex-1" onChange={(event) => setQuery(event.target.value)} placeholder={t("browser.signins.search", { count: read.sites.length })} value={query} />
								<Button onClick={() => setUnticked(ticked.length === 0 ? new Set() : new Set(read.sites.map((site) => site.site)))} type="button" variant="ghost">
									{t(ticked.length === 0 ? "browser.signins.tickAll" : "browser.signins.untickAll")}
								</Button>
							</div>
							<ul className="max-h-72 overflow-y-auto rounded-lg border border-border">
								{shown.map((site) => (
									<li key={site.site}>
										<label className="flex items-center gap-2 px-3 py-1.5 text-sm">
											<Checkbox checked={!unticked.has(site.site)} onCheckedChange={(on) => toggle(site.site, on === true)} />
											<span className="flex-1 truncate">{site.site}</span>
											<span className="text-caption text-passive">{t("browser.signins.cookies", { count: site.cookies })}</span>
										</label>
									</li>
								))}
							</ul>
							<p className="text-xs text-muted-foreground">{t("browser.signins.warning")}</p>
						</div>
					) : null}
				</div>
				<div className={settingsDialogFooterClass}>
					<div className="flex-1" />
					<DialogClose asChild>
						<Button disabled={busy === "send"} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					<Button disabled={busy !== "" || ticked.length === 0} onClick={() => void send()} type="button" variant="primary">
						{busy === "send" ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin" /> : null}
						{t("browser.signins.send", { count: ticked.length })}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

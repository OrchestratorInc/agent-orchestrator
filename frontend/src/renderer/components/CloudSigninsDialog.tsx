import { LoaderCircle } from "@/components/app-icons";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { warningText } from "./settings/BrowserImportDialog";

type Bridge = Partial<AoBridge>;
type Prepared = Awaited<ReturnType<AoBridge["cloud"]["prepareBrowserSignins"]>>;
export type CloudSigninsSent = Awaited<ReturnType<AoBridge["cloud"]["sendBrowserSignins"]>>;

export function bridgeErrorMessage(reason: unknown): string {
	const raw = reason instanceof Error ? reason.message : String(reason);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/, "").trim();
}

type Choice = { key: string; sourceId: string; profileId: string; label: string };

function profileChoices(sources: BrowserImportSource[]): Choice[] {
	return sources
		.filter((source) => source.cookieSupport !== "unsupported")
		.flatMap((source) => source.profilesDeferred
			? [{ key: `${source.id}:`, sourceId: source.id, profileId: "", label: source.name }]
			: source.profiles.map((profile) => ({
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
	initialSourceId,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	orgId: string;
	projectId: string;
	onSent: (saved: CloudSigninsSent) => void;
	initialSourceId?: string;
}) {
	const { t } = useTranslation();
	const bridge = aoBridge as Bridge;
	const [choices, setChoices] = useState<Choice[]>([]);
	const [choice, setChoice] = useState("");
	const [busy, setBusy] = useState<"" | "discover" | "read" | "send">("");
	const [error, setError] = useState("");
	const [read, setRead] = useState<Prepared | null>(null);
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [query, setQuery] = useState("");
	const generation = useRef(0);

	useEffect(() => {
		if (!open) return;
		const opened = ++generation.current;
		const live = () => generation.current === opened;
		setRead(null);
		setPicked(new Set());
		setQuery("");
		setError("");
		setBusy("discover");
		void (bridge.browserProfiles?.discoverImportSources() ?? Promise.resolve({ sources: [] })).then(
			(discovery) => {
				if (!live()) return;
				const found = profileChoices(discovery.sources);
				setChoices(found);
				const preferred = found.find((candidate) => candidate.sourceId === initialSourceId);
				setChoice((preferred?.profileId ? preferred : found.find((candidate) => candidate.profileId))?.key ?? "");
				if (found.length === 0) setError(t("browser.signins.noSource"));
				return preferred && !preferred.profileId ? choose(preferred.key, found) : undefined;
			},
			(reason) => live() && setError(bridgeErrorMessage(reason)),
		).finally(() => live() && setBusy(""));
		return () => {
			generation.current += 1;
			void bridge.cloud?.discardBrowserSignins();
		};
	}, [bridge, open, t]);

	const shown = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return (read?.sites ?? []).filter((site) => !needle || site.site.includes(needle));
	}, [query, read]);
	const ticked = (read?.sites ?? []).filter((site) => picked.has(site.site));

	async function choose(key: string, known = choices): Promise<void> {
		setChoice(key);
		setRead(null);
		setError("");
		const picked = known.find((candidate) => candidate.key === key);
		if (!picked || picked.profileId || !bridge.browserProfiles) return;
		const mine = generation.current;
		setBusy("discover");
		try {
			const discovery = await bridge.browserProfiles.discoverImportSources({ sourceId: picked.sourceId });
			if (generation.current !== mine) return;
			if (discovery.warnings?.includes("safari-access-denied")) {
				setChoice("");
				setError(t("settings.browserImport.safariAccessUnavailable"));
				return;
			}
			const hydrated = profileChoices(discovery.sources.filter((source) => source.id === picked.sourceId && !source.profilesDeferred));
			setChoices((current) => current.flatMap((candidate) => candidate.key === key ? hydrated : [candidate]));
			setChoice(hydrated[0]?.key ?? "");
		} catch (reason) {
			if (generation.current !== mine) return;
			setChoice("");
			setError(bridgeErrorMessage(reason));
		} finally {
			if (generation.current === mine) setBusy("");
		}
	}

	async function readSignins(): Promise<void> {
		const picked = choices.find((candidate) => candidate.key === choice);
		if (!picked?.profileId || !bridge.cloud) return;
		const mine = generation.current;
		setBusy("read");
		setError("");
		setRead(null);
		try {
			const prepared = await bridge.cloud.prepareBrowserSignins({ sourceId: picked.sourceId, profileIds: [picked.profileId] });
			if (generation.current !== mine) return;
			setRead(prepared);
			setPicked(new Set());
		} catch (reason) {
			if (generation.current === mine) setError(bridgeErrorMessage(reason));
		} finally {
			if (generation.current === mine) setBusy("");
		}
	}

	async function send(): Promise<void> {
		if (!read || !bridge.cloud) return;
		const sent = generation.current;
		setBusy("send");
		setError("");
		try {
			const saved = await bridge.cloud.sendBrowserSignins({ token: read.token, sites: ticked.map((site) => site.site), orgId, projectId });
			if (generation.current === sent) onOpenChange(false);
			onSent(saved);
		} catch (reason) {
			if (generation.current === sent) setError(bridgeErrorMessage(reason));
		} finally {
			if (generation.current === sent) setBusy("");
		}
	}

	function contents(site: Prepared["sites"][number]): string {
		const parts = [
			...(site.cookies > 0 ? [t("browser.signins.cookies", { count: site.cookies })] : []),
			...(site.origins > 0 ? [t("browser.signins.siteData")] : []),
		];
		return parts.join(" · ");
	}

	function toggle(site: string, on: boolean): void {
		setPicked((current) => {
			const next = new Set(current);
			if (on) next.add(site);
			else next.delete(site);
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
							<Select disabled={busy !== "" || choices.length === 0} onValueChange={(value) => void choose(value)} value={choice}>
								<SelectTrigger><SelectValue /></SelectTrigger>
								<SelectContent>
									{choices.map((candidate) => <SelectItem key={candidate.key} value={candidate.key}>{candidate.label}</SelectItem>)}
								</SelectContent>
							</Select>
						</label>
						<Button disabled={busy !== "" || !choices.find((candidate) => candidate.key === choice)?.profileId} onClick={() => void readSignins()} type="button" variant="secondary">
							{busy === "read" ? <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin" /> : null}
							{t("browser.signins.read")}
						</Button>
					</div>
					{read ? (
						<div className="flex min-h-0 flex-col gap-2">
							<div className="flex items-center gap-2">
								<Input aria-label={t("browser.signins.search", { count: read.sites.length })} className="flex-1" onChange={(event) => setQuery(event.target.value)} placeholder={t("browser.signins.search", { count: read.sites.length })} value={query} />
								<Button onClick={() => setPicked(ticked.length === 0 ? new Set(read.sites.map((site) => site.site)) : new Set())} type="button" variant="ghost">
									{t(ticked.length === 0 ? "browser.signins.tickAll" : "browser.signins.untickAll")}
								</Button>
							</div>
							<ul className="max-h-72 overflow-y-auto rounded-lg border border-border">
								{shown.map((site) => (
									<li key={site.site}>
										<label className="flex items-center gap-2 px-3 py-1.5 text-sm">
											<Checkbox checked={picked.has(site.site)} onCheckedChange={(on) => toggle(site.site, on === true)} />
											<span className="flex-1 truncate">{site.site}</span>
											<span className="text-caption text-passive">{contents(site)}</span>
										</label>
									</li>
								))}
							</ul>
							{read.warnings.map((warning) => <p className="text-xs text-muted-foreground" key={warning.code}>{warningText(warning)}</p>)}
							<p className="text-xs text-muted-foreground">{t("browser.signins.warning")}</p>
							<p className="text-xs text-muted-foreground">{t("browser.signins.sharedNote")}</p>
						</div>
					) : null}
				</div>
				<div className={settingsDialogFooterClass}>
					<div className="flex-1" />
					<DialogClose asChild>
						<Button disabled={busy === "send"} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					<Button disabled={busy !== "" || ticked.length === 0} onClick={() => void send()} type="button" variant="primary">
						{busy === "send" ? <LoaderCircle aria-hidden="true" className="size-icon-sm animate-spin" /> : null}
						{t("browser.signins.send", { count: ticked.length })}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AoBridge } from "../../preload";
import type { BrowserImportSource } from "../../shared/browser-profile-import";
import { aoBridge } from "../lib/bridge";
import { useUiStore } from "../stores/ui-store";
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

export function BrowserSigninsDialog({
	open,
	onOpenChange,
	target,
	onSent,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	target: { orgId: string; projectId: string } | { viewId: string; profileId: string | null; profile: string };
	onSent: (sites: number, failed: number) => void;
}) {
	const { t } = useTranslation();
	const bridge = aoBridge as Bridge;
	const local = "viewId" in target;
	const [choices, setChoices] = useState<Choice[]>([]);
	const [choice, setChoice] = useState("");
	const [busy, setBusy] = useState<"" | "discover" | "read" | "send">("");
	const [error, setError] = useState("");
	const [read, setRead] = useState<Prepared | null>(null);
	const [unticked, setUnticked] = useState<Set<string>>(new Set());
	const [query, setQuery] = useState("");
	const generation = useRef(0);

	useEffect(() => {
		if (!open) return;
		const opened = ++generation.current;
		const live = () => generation.current === opened;
		setRead(null);
		setUnticked(new Set());
		setQuery("");
		setError("");
		setBusy("discover");
		void (bridge.browserProfiles?.discoverImportSources() ?? Promise.resolve({ sources: [] })).then(
			(discovery) => {
				if (!live()) return;
				const found = profileChoices(discovery.sources);
				setChoices(found);
				setChoice(found.find((candidate) => candidate.profileId)?.key ?? "");
				if (found.length === 0) setError(t("browser.signins.noSource"));
			},
			(reason) => live() && setError(bridgeErrorMessage(reason)),
		).finally(() => live() && setBusy(""));
		return () => {
			generation.current = opened + 1;
			if (local) void bridge.browser?.discardLocalSignins();
			else void bridge.cloud?.discardBrowserSignins();
		};
	}, [bridge, local, open, t]);

	const shown = useMemo(() => {
		const needle = query.trim().toLowerCase();
		return (read?.sites ?? []).filter((site) => !needle || site.site.includes(needle));
	}, [query, read]);
	const ticked = (read?.sites ?? []).filter((site) => !unticked.has(site.site));

	async function choose(key: string): Promise<void> {
		setChoice(key);
		setRead(null);
		setError("");
		const picked = choices.find((candidate) => candidate.key === key);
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
		if (!picked?.profileId) return;
		const mine = generation.current;
		setBusy("read");
		setError("");
		setRead(null);
		try {
			const input = { sourceId: picked.sourceId, profileIds: [picked.profileId] };
			const prepared = local
				? await aoBridge.browser.prepareLocalSignins({ ...input, viewId: target.viewId, profileId: target.profileId })
				: await aoBridge.cloud.prepareBrowserSignins(input);
			if (generation.current !== mine) return;
			setRead(prepared);
			setUnticked(new Set(local ? prepared.sites.map(({ site }) => site) : []));
		} catch (reason) {
			if (generation.current === mine) setError(bridgeErrorMessage(reason));
		} finally {
			if (generation.current === mine) setBusy("");
		}
	}

	async function send(): Promise<void> {
		if (!read) return;
		const sent = generation.current;
		setBusy("send");
		setError("");
		try {
			const input = { token: read.token, sites: ticked.map((site) => site.site) };
			const saved = local
				? await aoBridge.browser.importLocalSignins({ ...input, viewId: target.viewId })
				: await aoBridge.cloud.sendBrowserSignins({ ...input, ...target });
			if (generation.current === sent) onOpenChange(false);
			onSent(saved.sites, saved.failed);
		} catch (reason) {
			const message = bridgeErrorMessage(reason);
			if (generation.current === sent) setError(message);
			else useUiStore.getState().showGlobalToast(message, undefined, "top-center");
		} finally {
			if (generation.current === sent) setBusy("");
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
					<DialogTitle className="settings-dialog-title">{local ? t("browser.signins.import") : t("browser.signins.title")}</DialogTitle>
					<DialogDescription>{local ? t("browser.signins.replace", { profile: target.profile }) : t("browser.signins.description")}</DialogDescription>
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
						<Button loading={busy === "read"} loadingLabel={t("common.loading")} disabled={busy !== "" || !choices.find((candidate) => candidate.key === choice)?.profileId} onClick={() => void readSignins()} type="button" variant="secondary">
							{t("browser.signins.read")}
						</Button>
					</div>
					{read ? (
						<div className="flex min-h-0 flex-col gap-2">
							<div className="flex items-center gap-2">
								<Input aria-label={t("browser.signins.search", { count: read.sites.length })} className="flex-1" onChange={(event) => setQuery(event.target.value)} placeholder={t("browser.signins.search", { count: read.sites.length })} value={query} />
								{!local || !query.trim() ? (
									<Button onClick={() => setUnticked(ticked.length === 0 ? new Set() : new Set(read.sites.map((site) => site.site)))} type="button" variant="ghost">
										{t(ticked.length === 0 ? "browser.signins.tickAll" : "browser.signins.untickAll")}
									</Button>
								) : null}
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
							{read.warnings.map((warning) => <p className="text-xs text-muted-foreground" key={warning.code}>{warningText(warning)}</p>)}
							{!local && <>
								<p className="text-xs text-muted-foreground">{t("browser.signins.warning")}</p>
								<p className="text-xs text-muted-foreground">{t("browser.signins.sharedNote")}</p>
							</>}
						</div>
					) : null}
				</div>
				<div className={settingsDialogFooterClass}>
					<div className="flex-1" />
					<DialogClose asChild>
						<Button disabled={busy === "send"} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					<Button loading={busy === "send"} loadingLabel={t(local ? "common.loading" : "browser.sending")} disabled={busy !== "" || ticked.length === 0} onClick={() => void send()} type="button" variant="primary">
						{local ? t("browser.signins.import") : t("browser.signins.send", { count: ticked.length })}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

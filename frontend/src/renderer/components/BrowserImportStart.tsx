import { ChevronRight, KeyRound } from "@/components/app-icons";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserImportResult, BrowserImportSource } from "../../shared/browser-profile-import";
import arcLogo from "../assets/browsers/arc.svg";
import braveLogo from "../assets/browsers/brave.svg";
import chromeLogo from "../assets/browsers/chrome.svg";
import chromiumLogo from "../assets/browsers/chromium.svg";
import edgeLogo from "../assets/browsers/edge.svg";
import firefoxLogo from "../assets/browsers/firefox.svg";
import safariLogo from "../assets/browsers/safari.svg";
import vivaldiLogo from "../assets/browsers/vivaldi.svg";
import zenLogo from "../assets/browsers/zen.svg";
import { skipIntroScreens } from "../lib/skip-intro-screens";
import { BrowserImportDialog } from "./settings/BrowserImportDialog";
import { Button } from "./ui/button";

export const BROWSER_IMPORT_START_DISMISSED_KEY = "ao.browser.importStart.dismissed";

const LOGOS: Record<string, string> = {
	"Google Chrome": chromeLogo,
	"Microsoft Edge": edgeLogo,
	Brave: braveLogo,
	Chromium: chromiumLogo,
	Vivaldi: vivaldiLogo,
	Arc: arcLogo,
	Safari: safariLogo,
	Firefox: firefoxLogo,
	Zen: zenLogo,
};

const profilesWithSiteData = new Set<string>();
const profilesWithoutSiteData = new Set<string>();
const siteDataGenerations = new Map<string, number>();
let signInSources: Promise<BrowserImportSource[]> | undefined;
let knownSignInSources: BrowserImportSource[] | undefined;

export function resetBrowserImportStartCache(): void {
	profilesWithSiteData.clear();
	profilesWithoutSiteData.clear();
	signInSources = undefined;
	knownSignInSources = undefined;
}

export function forgetBrowserImportSiteData(profileId: string): void {
	profilesWithSiteData.delete(profileId);
	profilesWithoutSiteData.delete(profileId);
	siteDataGenerations.set(profileId, (siteDataGenerations.get(profileId) ?? 0) + 1);
}

function loadSignInSources(): Promise<BrowserImportSource[]> {
	const bridge = window.ao?.browserProfiles;
	if (!bridge) return Promise.resolve([]);
	signInSources ??= bridge.discoverImportSources().then(
		(discovery) => {
			knownSignInSources = discovery.sources.filter((source) => source.cookieSupport !== "unsupported");
			return knownSignInSources;
		},
		(error: unknown) => {
			signInSources = undefined;
			throw error;
		},
	);
	return signInSources;
}

function readDismissed(): boolean {
	try {
		return window.localStorage.getItem(BROWSER_IMPORT_START_DISMISSED_KEY) === "1";
	} catch {
		return false;
	}
}

type Status = { profileId: string | null; state: "checking" | "show" | "hide"; sources: BrowserImportSource[] };

function initialStatus(profileId: string | null, dismissed: boolean): Status {
	if (dismissed || !profileId || profilesWithSiteData.has(profileId)) return { profileId, state: "hide", sources: [] };
	if (profilesWithoutSiteData.has(profileId) && knownSignInSources) {
		return { profileId, state: knownSignInSources.length ? "show" : "hide", sources: knownSignInSources };
	}
	return { profileId, state: "checking", sources: [] };
}

export function BrowserImportStart({
	blank,
	profileId,
	onUseProfile,
	fallback,
}: {
	blank: boolean;
	profileId: string | null;
	onUseProfile: (profileId: string) => Promise<boolean>;
	fallback: ReactNode;
}) {
	const { t } = useTranslation();
	const [dismissed, setDismissed] = useState(() => skipIntroScreens || readDismissed());
	const [status, setStatus] = useState<Status>(() => initialStatus(profileId, dismissed));
	const [dialogSourceId, setDialogSourceId] = useState<string | null>(null);
	const [recheck, setRecheck] = useState(0);
	const bridge = window.ao?.browserProfiles;

	useEffect(() => {
		if (!blank) return;
		const next = initialStatus(profileId, dismissed);
		setStatus(next);
		if (!profileId || next.state === "hide" || !bridge?.hasSiteData) return;
		let live = true;
		const generation = siteDataGenerations.get(profileId) ?? 0;
		void (async () => {
			try {
				const hasSiteData = await bridge.hasSiteData(profileId);
				const current = generation === (siteDataGenerations.get(profileId) ?? 0);
				if (hasSiteData) {
					if (current) {
						profilesWithSiteData.add(profileId);
						profilesWithoutSiteData.delete(profileId);
					}
					if (live) setStatus({ profileId, state: "hide", sources: [] });
					return;
				}
				if (current) profilesWithoutSiteData.add(profileId);
				const sources = await loadSignInSources();
				if (live) setStatus({ profileId, state: sources.length ? "show" : "hide", sources });
			} catch {
				if (live) setStatus({ profileId, state: "hide", sources: [] });
			}
		})();
		return () => {
			live = false;
		};
	}, [blank, bridge, dismissed, profileId, recheck]);

	const dismiss = useCallback(() => {
		try {
			window.localStorage.setItem(BROWSER_IMPORT_START_DISMISSED_KEY, "1");
		} catch {
			// Hidden for this run only.
		}
		setDismissed(true);
	}, []);

	const handleImported = useCallback(
		async (result?: BrowserImportResult) => {
			const signedIn = result?.entries.find((entry) => entry.importedCookies > 0);
			if (signedIn) {
				profilesWithSiteData.add(signedIn.destinationProfile.id);
				if (await onUseProfile(signedIn.destinationProfile.id)) {
					dismiss();
					return;
				}
			}
			setRecheck((count) => count + 1);
		},
		[dismiss, onUseProfile],
	);

	const current = status.profileId === profileId ? status : initialStatus(profileId, dismissed);
	const visible = blank && !dismissed && current.state === "show";

	return (
		<>
			{visible ? (
				<div className="absolute inset-0 flex overflow-y-auto p-5" data-testid="browser-import-start">
					<div className="m-auto flex w-full max-w-[340px] flex-col items-center text-center">
						<KeyRound aria-hidden="true" className="size-icon-display text-muted-foreground" />
						<h2 className="mt-3 text-subtitle font-semibold text-foreground">{t("browser.importStart.title")}</h2>
						<p className="mt-1 mb-4 text-xs text-muted-foreground">{t("browser.importStart.description")}</p>
						<ul className="flex w-full flex-col gap-1.5" aria-label={t("browser.importStart.sources")}>
							{current.sources.map((source) => (
								<li key={source.id}>
									<Button
										className="h-10 w-full justify-start gap-2.5 rounded-lg px-3 text-sm"
										onClick={() => setDialogSourceId(source.id)}
										size="none"
										type="button"
										variant="secondary"
									>
										{LOGOS[source.name] ? (
											<img alt="" aria-hidden="true" className="size-icon-lg shrink-0" draggable={false} src={LOGOS[source.name]} />
										) : (
											<span aria-hidden="true" className="size-icon-lg shrink-0 rounded-full bg-muted" />
										)}
										<span className="min-w-0 flex-1 truncate text-left">{source.name}</span>
										{source.profilesDeferred ? null : (
											<span className="shrink-0 text-caption text-muted-foreground">
												{t("browser.importStart.profiles", { count: source.profiles.length })}
											</span>
										)}
										<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
									</Button>
								</li>
							))}
						</ul>
						<Button className="mt-3" onClick={dismiss} size="sm" type="button" variant="quiet">
							{t("browser.importStart.skip")}
						</Button>
					</div>
				</div>
			) : blank && current.state === "hide" ? (
				fallback
			) : null}
			<BrowserImportDialog
				initialSourceId={dialogSourceId ?? undefined}
				onImported={(result) => void handleImported(result)}
				onOpenChange={(open) => {
					if (!open) setDialogSourceId(null);
				}}
				open={dialogSourceId !== null}
			/>
		</>
	);
}

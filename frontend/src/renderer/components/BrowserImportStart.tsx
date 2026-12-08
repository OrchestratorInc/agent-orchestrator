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
import { BrowserImportDialog } from "./settings/BrowserImportDialog";
import { Button } from "./ui/button";

const DISMISSED_KEY = "ao.browser.importStart.dismissed";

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

function readDismissed(): boolean {
	try {
		return window.localStorage.getItem(DISMISSED_KEY) === "1";
	} catch {
		return false;
	}
}

export function BrowserImportStart({
	profileId,
	onUseProfile,
	fallback,
}: {
	profileId: string | null;
	onUseProfile: (profileId: string) => void;
	fallback: ReactNode;
}) {
	const { t } = useTranslation();
	const [dismissed, setDismissed] = useState(readDismissed);
	const [sources, setSources] = useState<BrowserImportSource[]>([]);
	const [checkedProfileId, setCheckedProfileId] = useState<string | null>(null);
	const [dialogSourceId, setDialogSourceId] = useState<string | null>(null);
	const [recheck, setRecheck] = useState(0);
	const bridge = window.ao?.browserProfiles;

	useEffect(() => {
		setSources([]);
		setCheckedProfileId(null);
		if (dismissed || !profileId || !bridge?.hasSiteData) return;
		let live = true;
		void (async () => {
			try {
				if (await bridge.hasSiteData(profileId)) return;
				const discovery = await bridge.discoverImportSources();
				if (!live) return;
				setSources(discovery.sources);
				setCheckedProfileId(profileId);
			} catch {
				// The plain placeholder stays.
			}
		})();
		return () => {
			live = false;
		};
	}, [bridge, dismissed, profileId, recheck]);

	const dismiss = useCallback(() => {
		try {
			window.localStorage.setItem(DISMISSED_KEY, "1");
		} catch {
			// Hidden for this run only.
		}
		setDismissed(true);
	}, []);

	const handleImported = useCallback(
		(result?: BrowserImportResult) => {
			const imported = result?.entries.find((entry) => entry.importedCookies > 0) ?? result?.entries[0];
			if (imported) onUseProfile(imported.destinationProfile.id);
			if (result?.entries.some((entry) => entry.importedCookies + entry.importedHistoryEntries > 0)) dismiss();
			else setRecheck((count) => count + 1);
		},
		[dismiss, onUseProfile],
	);

	const visible = !dismissed && checkedProfileId === profileId && profileId !== null && sources.length > 0;

	return (
		<>
			{visible ? (
				<div className="absolute inset-0 flex overflow-y-auto p-5" data-testid="browser-import-start">
					<div className="m-auto flex w-full max-w-[340px] flex-col items-center text-center">
						<KeyRound aria-hidden="true" className="size-icon-display text-muted-foreground" />
						<h2 className="mt-3 text-base font-semibold text-foreground">{t("browser.importStart.title")}</h2>
						<p className="mt-1 mb-4 text-xs text-muted-foreground">{t("browser.importStart.description")}</p>
						<ul className="flex w-full flex-col gap-1.5" aria-label={t("browser.importStart.sources")}>
							{sources.map((source) => (
								<li key={source.id}>
									<button
										className="flex h-10 w-full items-center gap-2.5 rounded-lg bg-card px-3 text-left text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
										onClick={() => setDialogSourceId(source.id)}
										type="button"
									>
										{LOGOS[source.name] ? (
											<img alt="" aria-hidden="true" className="size-icon-lg shrink-0" draggable={false} src={LOGOS[source.name]} />
										) : (
											<span aria-hidden="true" className="size-icon-lg shrink-0 rounded-full bg-muted" />
										)}
										<span className="min-w-0 flex-1 truncate">{source.name}</span>
										{source.profilesDeferred ? null : (
											<span className="shrink-0 text-caption text-muted-foreground">
												{t("browser.importStart.profiles", { count: source.profiles.length })}
											</span>
										)}
										<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
									</button>
								</li>
							))}
						</ul>
						<Button className="mt-3" onClick={dismiss} size="sm" type="button" variant="quiet">
							{t("browser.importStart.skip")}
						</Button>
					</div>
				</div>
			) : (
				fallback
			)}
			<BrowserImportDialog
				initialSourceId={dialogSourceId ?? undefined}
				onImported={handleImported}
				onOpenChange={(open) => {
					if (!open) setDialogSourceId(null);
				}}
				open={dialogSourceId !== null}
			/>
		</>
	);
}

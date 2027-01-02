import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserHistoryPage, BrowserHistoryPages, BrowserHistorySuggestion } from "../../shared/browser-profile-import";
import type { BrowserViewModel } from "../hooks/useBrowserView";
import { aoBridge } from "../lib/bridge";
import { formatTimeCompact } from "../lib/format-time";
import { cn } from "../lib/utils";
import { BrowserSuggestionIcon, faviconForOpenTab } from "./BrowserSuggestionIcon";
import { RutoIllustration } from "./illustrations/RutoIllustration";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "./NavRowHighlight";
import { Input } from "./ui/input";
import { Pressable, type PressableProps } from "./ui/pressable";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

const NO_PAGES: BrowserHistoryPages = { mostVisited: [], recent: [] };
const MATCH_LIMIT = 5;
const MATCH_DELAY_MS = 120;

function siteOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

function PageRow({
	icon,
	meta,
	page,
	selected = false,
	...props
}: PressableProps & { icon: ReactNode; meta?: string; page: BrowserHistorySuggestion; selected?: boolean }) {
	return (
		<Pressable
			className={cn("flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5", NAV_ROW_HIGHLIGHT_HOST_CLASS)}
			title={page.url}
			{...props}
		>
			<NavRowHighlight active={selected} />
			{icon}
			<span className="flex min-w-0 flex-1 items-baseline gap-2.5">
				<span className="min-w-0 truncate text-control leading-5 font-medium text-foreground">{page.title ?? page.url}</span>
				{page.title ? (
					<span className="hidden max-w-1/2 shrink-0 truncate text-xs text-muted-foreground @xs:block">{siteOf(page.url)}</span>
				) : null}
				{meta ? <span className="ml-auto shrink-0 text-xs tabular-nums text-muted-foreground">{meta}</span> : null}
			</span>
		</Pressable>
	);
}

export function BrowserStartPage({
	onNavigate,
	profileId,
	tabs,
	viewId,
}: {
	onNavigate: (url: string) => void;
	profileId: string | null;
	tabs: BrowserViewModel["tabs"];
	viewId: string;
}) {
	const { t } = useTranslation();
	const matchesId = useId();
	const [pages, setPages] = useState<BrowserHistoryPages | null>(profileId ? null : NO_PAGES);
	const [query, setQuery] = useState("");
	const [matches, setMatches] = useState<BrowserHistorySuggestion[]>([]);
	const [activeMatch, setActiveMatch] = useState(-1);
	const trimmedQuery = query.trim();

	useEffect(() => {
		if (!profileId) {
			setPages(NO_PAGES);
			return;
		}
		let current = true;
		void aoBridge.browser.historyPages(viewId).then(
			(next) => {
				if (current) setPages(next);
			},
			() => {
				if (current) setPages(NO_PAGES);
			},
		);
		return () => {
			current = false;
		};
	}, [profileId, viewId]);

	useEffect(() => {
		setActiveMatch(-1);
		if (!profileId || !trimmedQuery) {
			setMatches([]);
			return;
		}
		let current = true;
		const timer = window.setTimeout(() => {
			void aoBridge.browser.historySuggestions({ viewId, query: trimmedQuery }).then(
				(next) => {
					if (!current) return;
					setMatches(next.slice(0, MATCH_LIMIT));
					setActiveMatch(-1);
				},
				() => {
					if (!current) return;
					setMatches([]);
					setActiveMatch(-1);
				},
			);
		}, MATCH_DELAY_MS);
		return () => {
			current = false;
			window.clearTimeout(timer);
		};
	}, [profileId, trimmedQuery, viewId]);

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const target = matches[activeMatch]?.url ?? trimmedQuery;
		if (target) onNavigate(target);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Escape" && query) {
			event.preventDefault();
			setQuery("");
			return;
		}
		if (matches.length === 0 || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
		event.preventDefault();
		const step = event.key === "ArrowDown" ? 1 : -1;
		setActiveMatch((index) => (index < 0 && step < 0 ? matches.length - 1 : (index + step + matches.length) % matches.length));
	};

	const iconFor = (url: string) => (
		<BrowserSuggestionIcon cachedFavicon={faviconForOpenTab(url, tabs)} url={url} viewId={viewId} />
	);
	const listPages = (list: BrowserHistoryPage[], meta: (page: BrowserHistoryPage) => string) =>
		list.map((page) => (
			<PageRow icon={iconFor(page.url)} key={page.url} meta={meta(page)} onClick={() => onNavigate(page.url)} page={page} />
		));
	const hasPages = pages !== null && pages.recent.length > 0;

	return (
		<div className={cn("absolute inset-0 flex overflow-y-auto p-5", pages === null && "invisible")} data-testid="browser-start-page">
			<div className="m-auto flex w-full max-w-105 flex-col items-center">
				<RutoIllustration className="shrink-0" scene="browser" />
				<form className="browser-panel__start-search w-full max-w-80" onSubmit={submit}>
					<Input
						aria-activedescendant={activeMatch >= 0 ? `${matchesId}-${activeMatch}` : undefined}
						aria-autocomplete="list"
						aria-controls={matches.length > 0 ? matchesId : undefined}
						aria-expanded={matches.length > 0}
						aria-label={t("browser.urlPlaceholder")}
						autoComplete="off"
						onChange={(event) => setQuery(event.target.value)}
						onKeyDown={handleKeyDown}
						placeholder={t("browser.urlPlaceholder")}
						role="combobox"
						spellCheck={false}
						value={query}
					/>
				</form>
				{hasPages ? (
					<div className="@container relative mt-5 w-full">
						<Tabs className={cn("flex flex-col items-center", trimmedQuery && "invisible")} defaultValue="mostVisited">
							<TabsList aria-label={t("browser.start.pages")} className="mb-2" variant="segmented">
								<TabsTrigger value="mostVisited">{t("browser.start.mostVisited")}</TabsTrigger>
								<TabsTrigger value="history">{t("browser.start.history")}</TabsTrigger>
							</TabsList>
							<TabsContent className="w-full" value="mostVisited">
								{listPages(pages.mostVisited, (page) => t("browser.start.visits", { count: page.visitCount }))}
							</TabsContent>
							<TabsContent className="w-full" value="history">
								{listPages(pages.recent, (page) => formatTimeCompact(page.lastVisited))}
							</TabsContent>
						</Tabs>
						{matches.length > 0 ? (
							<div aria-label={t("browser.urlSuggestions")} className="absolute inset-0" id={matchesId} role="listbox">
								{matches.map((match, index) => (
									<PageRow
										aria-selected={index === activeMatch}
										icon={iconFor(match.url)}
										id={`${matchesId}-${index}`}
										key={match.url}
										onClick={() => onNavigate(match.url)}
										page={match}
										role="option"
										selected={index === activeMatch}
										tabIndex={-1}
									/>
								))}
							</div>
						) : null}
					</div>
				) : (
					<p className="mt-3 text-center text-xs text-muted-foreground">{t("browser.emptyUrl")}</p>
				)}
			</div>
		</div>
	);
}

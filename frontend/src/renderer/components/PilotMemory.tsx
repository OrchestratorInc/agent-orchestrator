import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	MEMORY_PAGE_SIZE, memoryListOptions, memoryPageOptions, memoryRelatedOptions,
	type MemoryFilters, type MemoryLink, type MemoryPage, type MemoryProject,
} from "../lib/memory-api";
import { RefreshCw, Search } from "./app-icons";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";

/** The value is what the daemon filters by. "" is the default and "all" includes every status. */
const STATUSES = [
	["", "status.default"], ["draft", "status.draft"], ["active", "status.active"], ["disputed", "status.disputed"],
	["superseded", "status.superseded"], ["archived", "status.archived"], ["all", "status.any"],
] as const;

/** The facts that describe one page, in one line. Empty facts are left out. */
function facts(t: TFunction, page: Pick<MemoryPage, "kind" | "status" | "confidence" | "review_after">): string {
	return [page.kind, page.status,
		page.confidence && t("pilot.memory.confidence", { value: page.confidence }),
		page.review_after && t("pilot.memory.review", { date: page.review_after })]
		.filter(Boolean).join(" · ");
}

/**
 * A read-only browser for the Datashard memory of one project. It lists pages,
 * searches and filters them, and shows one page with its related pages. It
 * has no action that writes. The daemon route behind it has no write operation.
 */
export function MemoryTab({ project, name }: { project: MemoryProject; name: string }) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState({ query: "", scope: "" });
	const [filters, setFilters] = useState<MemoryFilters>({ query: "", scope: "", status: "", offset: 0 });
	// The pages that the reader opened. The last one is on screen. Related links push, Back pops.
	const [trail, setTrail] = useState<string[]>([]);
	const current = trail.at(-1);
	return <section className="pilot-memory" aria-label={t("pilot.memory.region", { name })}>
		{current ? <MemoryReader project={project} pageId={current} push={id => setTrail([...trail, id])} back={() => setTrail(trail.slice(0, -1))} /> :
			<MemoryList project={project} name={name} draft={draft} setDraft={setDraft} filters={filters} setFilters={setFilters} open={id => setTrail([id])} />}
	</section>;
}

type ListProps = {
	project: MemoryProject; name: string;
	draft: { query: string; scope: string }; setDraft: (draft: { query: string; scope: string }) => void;
	filters: MemoryFilters; setFilters: (filters: MemoryFilters) => void; open: (id: string) => void;
};

function MemoryList({ project, name, draft, setDraft, filters, setFilters, open }: ListProps) {
	const { t } = useTranslation();
	const { data, error, isFetching, isPending, refetch } = useQuery(memoryListOptions(project, filters));
	const searching = Boolean(filters.query || filters.scope || filters.status);
	return <>
		<header>
			<h2>{t("pilot.memory.heading")}</h2>
			<small>{name}</small>
			<Button type="button" variant="quiet" size="icon-xs" aria-label={t("pilot.memory.refresh")} disabled={isFetching} onClick={() => void refetch()}><RefreshCw width={14} height={14} /></Button>
		</header>
		<form role="search" className="pilot-memory-filters" onSubmit={event => {
			event.preventDefault();
			setFilters({ ...filters, query: draft.query.trim(), scope: draft.scope.trim(), offset: 0 });
		}}>
			<label><span>{t("pilot.memory.searchField")}</span>
				<Input aria-label={t("pilot.memory.searchLabel")} placeholder={t("pilot.memory.searchPlaceholder")} value={draft.query} onChange={event => setDraft({ ...draft, query: event.target.value })} /></label>
			<label><span>{t("pilot.memory.scopeField")}</span>
				<Input aria-label={t("pilot.memory.scopeField")} placeholder="project/team" value={draft.scope} onChange={event => setDraft({ ...draft, scope: event.target.value })} /></label>
			<label><span>{t("pilot.memory.statusField")}</span>
				<select aria-label={t("pilot.memory.statusField")} value={filters.status} onChange={event => setFilters({ ...filters, status: event.target.value, offset: 0 })}>
					{STATUSES.map(([value, label]) => <option key={value} value={value}>{t(`pilot.memory.${label}`)}</option>)}
				</select></label>
			<Button type="submit" variant="secondary" size="sm"><Search width={14} height={14} /> {t("pilot.memory.searchButton")}</Button>
		</form>
		{isPending && <p role="status">{t("pilot.memory.loading")}</p>}
		{error && <p role="alert">{t("pilot.memory.error", { message: error.message })}</p>}
		{data && !data.bound && <p role="status">{t("pilot.memory.unbound")}</p>}
		{data?.bound && !data.results.length && <p role="status">{searching ? t("pilot.memory.noMatch") : t("pilot.memory.noPages")}</p>}
		{!!data?.results.length && <ul className="pilot-memory-pages" aria-label={t("pilot.memory.pages")}>
			{data.results.map(page => <li key={page.id}>
				<Pressable className="pilot-memory-page" onClick={() => open(page.id)}>
					<strong>{page.title}</strong>
					<small>{facts(t, page)}{page.needs_review && " · " + t("pilot.memory.needsReview")}</small>
					<span>{page.summary}</span>
				</Pressable>
			</li>)}
		</ul>}
		{data?.bound && (filters.offset > 0 || data.next_offset !== null) && <footer className="pilot-memory-paging">
			<Button type="button" variant="quiet" size="sm" disabled={filters.offset === 0 || isFetching}
				onClick={() => setFilters({ ...filters, offset: Math.max(0, filters.offset - MEMORY_PAGE_SIZE) })}>{t("pilot.memory.previous")}</Button>
			<small>{t("pilot.memory.range", { from: filters.offset + 1, to: filters.offset + data.results.length })}</small>
			<Button type="button" variant="quiet" size="sm" disabled={data.next_offset === null || isFetching}
				onClick={() => setFilters({ ...filters, offset: data.next_offset ?? filters.offset })}>{t("pilot.memory.next")}</Button>
		</footer>}
	</>;
}

function MemoryReader({ project, pageId, push, back }: { project: MemoryProject; pageId: string; push: (id: string) => void; back: () => void }) {
	const { t } = useTranslation();
	const page = useInfiniteQuery(memoryPageOptions(project, pageId));
	const related = useQuery(memoryRelatedOptions(project, pageId));
	const first = page.data?.pages[0];
	const meta = first?.metadata;
	const text = page.data?.pages.map(chunk => chunk.body).join("") ?? "";
	const links: MemoryLink[] = related.data?.results ?? [];
	return <article className="pilot-memory-reader">
		<header>
			<Button type="button" variant="quiet" size="sm" onClick={back}>{t("pilot.memory.back")}</Button>
			<h2>{meta?.title ?? pageId}</h2>
		</header>
		{page.isPending && <p role="status">{t("pilot.memory.loadingPage")}</p>}
		{page.error && <p role="alert">{t("pilot.memory.pageError", { message: page.error.message })}</p>}
		{meta && <>
			<p className="pilot-memory-facts">{facts(t, meta)}{first.needs_review && " · " + t("pilot.memory.needsReview")}</p>
			<p className="pilot-memory-facts">{meta.scope}{!!meta.tags?.length && " · " + meta.tags.join(", ")}</p>
			{!!first.review_reasons?.length && <p role="status">{t("pilot.memory.reviewReasons", { reasons: first.review_reasons.join("; ") })}</p>}
			{meta.summary && <p>{meta.summary}</p>}
			{/* Page text is untrusted reference data. It shows as plain text, never as HTML. */}
			<pre className="pilot-memory-body" aria-label={t("pilot.memory.pageText")}>{text}</pre>
			{page.hasNextPage && <Button type="button" variant="secondary" size="sm" disabled={page.isFetchingNextPage} onClick={() => void page.fetchNextPage()}>
				{page.isFetchingNextPage ? t("pilot.memory.loadingMore") : t("pilot.memory.showMore")}</Button>}
			<section aria-label={t("pilot.memory.related")}>
				<h3>{t("pilot.memory.related")}</h3>
				{related.isPending && <p role="status">{t("pilot.memory.loadingRelated")}</p>}
				{related.error && <p role="alert">{t("pilot.memory.relatedError", { message: related.error.message })}</p>}
				{related.data && !links.length && <p>{t("pilot.memory.noRelated")}</p>}
				<ul>{links.map(link => <li key={link.direction + (link.id ?? link.ref)}>
					{link.id && !link.missing ?
						<Pressable className="pilot-memory-link" onClick={() => push(link.id!)}>{link.title ?? link.id}<small>{link.relation} · {link.direction}</small></Pressable> :
						<span>{link.title ?? link.id ?? link.ref}<small>{link.relation} · {link.missing ? t("pilot.memory.missing") : link.direction}</small></span>}
				</li>)}</ul>
				{related.data?.has_more && <p><small>{t("pilot.memory.moreRelated")}</small></p>}
			</section>
		</>}
	</article>;
}

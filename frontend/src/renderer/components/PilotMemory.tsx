import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	MEMORY_PAGE_SIZE, memoryListOptions, memoryPageOptions, memoryRelatedOptions,
	type MemoryFilters, type MemoryLink, type MemoryPage, type MemoryProject,
} from "../lib/memory-api";
import { RefreshCw, Search } from "./app-icons";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";

const STATUSES = [
	["", "Active and disputed"], ["draft", "Draft"], ["active", "Active"], ["disputed", "Disputed"],
	["superseded", "Superseded"], ["archived", "Archived"], ["all", "Any status"],
] as const;

/** The facts that describe one page, in one line. Empty facts are left out. */
function facts(page: Pick<MemoryPage, "kind" | "status" | "confidence" | "review_after">): string {
	return [page.kind, page.status, page.confidence && "confidence " + page.confidence, page.review_after && "review " + page.review_after]
		.filter(Boolean).join(" · ");
}

/**
 * A read-only browser for the Datashard memory of one project. It lists pages,
 * searches and filters them, and shows one page with its related pages. It
 * has no action that writes. The daemon route behind it has no write operation.
 */
export function MemoryTab({ project, name }: { project: MemoryProject; name: string }) {
	const [draft, setDraft] = useState({ query: "", scope: "" });
	const [filters, setFilters] = useState<MemoryFilters>({ query: "", scope: "", status: "", offset: 0 });
	// The pages that the reader opened. The last one is on screen. Related links push, Back pops.
	const [trail, setTrail] = useState<string[]>([]);
	const current = trail.at(-1);
	return <section className="pilot-memory" aria-label={name + " memory"}>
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
	const { data, error, isFetching, isPending, refetch } = useQuery(memoryListOptions(project, filters));
	const searching = Boolean(filters.query || filters.scope || filters.status);
	return <>
		<header>
			<h2>Memory</h2>
			<small>{name}</small>
			<Button type="button" variant="quiet" size="icon-xs" aria-label="Refresh memory" disabled={isFetching} onClick={() => void refetch()}><RefreshCw width={14} height={14} /></Button>
		</header>
		<form role="search" className="pilot-memory-filters" onSubmit={event => {
			event.preventDefault();
			setFilters({ ...filters, query: draft.query.trim(), scope: draft.scope.trim(), offset: 0 });
		}}>
			<label><span>Search</span>
				<Input aria-label="Search memory" placeholder="Search pages" value={draft.query} onChange={event => setDraft({ ...draft, query: event.target.value })} /></label>
			<label><span>Scope</span>
				<Input aria-label="Scope" placeholder="project/team" value={draft.scope} onChange={event => setDraft({ ...draft, scope: event.target.value })} /></label>
			<label><span>Status</span>
				<select aria-label="Status" value={filters.status} onChange={event => setFilters({ ...filters, status: event.target.value, offset: 0 })}>
					{STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
				</select></label>
			<Button type="submit" variant="secondary" size="sm"><Search width={14} height={14} /> Search</Button>
		</form>
		{isPending && <p role="status">Loading memory…</p>}
		{error && <p role="alert">Memory unavailable. {error.message}</p>}
		{data && !data.bound && <p role="status">This project has no Datashard memory. Add a <code>.datashard.json</code> binding to the project folder to see its memory here.</p>}
		{data?.bound && !data.results.length && <p role="status">{searching ? "No pages match." : "This project has no memory pages yet."}</p>}
		{!!data?.results.length && <ul className="pilot-memory-pages" aria-label="Memory pages">
			{data.results.map(page => <li key={page.id}>
				<Pressable className="pilot-memory-page" onClick={() => open(page.id)}>
					<strong>{page.title}</strong>
					<small>{facts(page)}{page.needs_review && " · needs review"}</small>
					<span>{page.summary}</span>
				</Pressable>
			</li>)}
		</ul>}
		{data?.bound && (filters.offset > 0 || data.next_offset !== null) && <footer className="pilot-memory-paging">
			<Button type="button" variant="quiet" size="sm" disabled={filters.offset === 0 || isFetching}
				onClick={() => setFilters({ ...filters, offset: Math.max(0, filters.offset - MEMORY_PAGE_SIZE) })}>Previous</Button>
			<small>Pages {filters.offset + 1}–{filters.offset + data.results.length}</small>
			<Button type="button" variant="quiet" size="sm" disabled={data.next_offset === null || isFetching}
				onClick={() => setFilters({ ...filters, offset: data.next_offset ?? filters.offset })}>Next</Button>
		</footer>}
	</>;
}

function MemoryReader({ project, pageId, push, back }: { project: MemoryProject; pageId: string; push: (id: string) => void; back: () => void }) {
	const page = useInfiniteQuery(memoryPageOptions(project, pageId));
	const related = useQuery(memoryRelatedOptions(project, pageId));
	const first = page.data?.pages[0];
	const meta = first?.metadata;
	const text = page.data?.pages.map(chunk => chunk.body).join("") ?? "";
	const links: MemoryLink[] = related.data?.results ?? [];
	return <article className="pilot-memory-reader">
		<header>
			<Button type="button" variant="quiet" size="sm" onClick={back}>← Back</Button>
			<h2>{meta?.title ?? pageId}</h2>
		</header>
		{page.isPending && <p role="status">Loading page…</p>}
		{page.error && <p role="alert">Page unavailable. {page.error.message}</p>}
		{meta && <>
			<p className="pilot-memory-facts">{facts(meta)}{first.needs_review && " · needs review"}</p>
			<p className="pilot-memory-facts">{meta.scope}{!!meta.tags?.length && " · " + meta.tags.join(", ")}</p>
			{!!first.review_reasons?.length && <p role="status">Needs review: {first.review_reasons.join("; ")}</p>}
			{meta.summary && <p>{meta.summary}</p>}
			{/* Page text is untrusted reference data. It shows as plain text, never as HTML. */}
			<pre className="pilot-memory-body" aria-label="Page text">{text}</pre>
			{page.hasNextPage && <Button type="button" variant="secondary" size="sm" disabled={page.isFetchingNextPage} onClick={() => void page.fetchNextPage()}>
				{page.isFetchingNextPage ? "Loading…" : "Show more"}</Button>}
			<section aria-label="Related pages">
				<h3>Related pages</h3>
				{related.isPending && <p role="status">Loading related pages…</p>}
				{related.error && <p role="alert">Related pages unavailable. {related.error.message}</p>}
				{related.data && !links.length && <p>No related pages.</p>}
				<ul>{links.map(link => <li key={link.direction + (link.id ?? link.ref)}>
					{link.id && !link.missing ?
						<Pressable className="pilot-memory-link" onClick={() => push(link.id!)}>{link.title ?? link.id}<small>{link.relation} · {link.direction}</small></Pressable> :
						<span>{link.title ?? link.id ?? link.ref}<small>{link.relation} · {link.missing ? "missing page" : link.direction}</small></span>}
				</li>)}</ul>
				{related.data?.has_more && <p><small>More related pages exist than are shown.</small></p>}
			</section>
		</>}
	</article>;
}

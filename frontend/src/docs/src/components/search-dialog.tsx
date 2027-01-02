"use client";

import { type SearchClient, useDocsSearch } from "fumadocs-core/search/client";
import { oramaStaticClient } from "fumadocs-core/search/client/orama-static";
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps,
} from "fumadocs-ui/components/dialog/search";

const orama = oramaStaticClient({ from: "/api/search" });

function normalizeTitle(text: string) {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

const client: SearchClient = {
  ...orama,
  async search(query) {
    const results = await orama.search(query);
    const title = normalizeTitle(query);
    const start = results.findIndex(
      (item) => item.type === "page" && normalizeTitle(item.content.replace(/<\/?mark>/g, "")) === title,
    );
    if (start <= 0) return results;

    let end = start + 1;
    while (end < results.length && results[end].type !== "page") end++;
    return [...results.slice(start, end), ...results.slice(0, start), ...results.slice(end)];
  },
};

/**
 * Searches the English index whatever the interface language is. The default
 * dialog would look for a per-language index, and the articles are English.
 */
export function DocsSearchDialog(props: SharedProps) {
  const { search, setSearch, query } = useDocsSearch({ client });

  return (
    <SearchDialog search={search} onSearchChange={setSearch} isLoading={query.isLoading} {...props}>
      <SearchDialogOverlay className="z-60" />
      <SearchDialogContent className="docs-search-dialog z-60">
        <SearchDialogHeader className="shrink-0">
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList className="docs-search-results" items={query.data === "empty" ? null : query.data} />
      </SearchDialogContent>
    </SearchDialog>
  );
}

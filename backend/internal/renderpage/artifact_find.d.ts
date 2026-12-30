export type ArtifactSearchAnchor = Pick<Range, "startContainer" | "startOffset" | "endContainer" | "endOffset"> & { startText: string | null; endText: string | null; row?: string | null };
/** One occurrence may span slots in different DOM roots. */
export type ArtifactSearchMatch = Range[];
export type ArtifactSearchPreparedText = {
  readonly text: string;
  readonly starts: readonly number[];
  readonly ends: readonly number[];
  readonly identity?: boolean;
};
export interface ArtifactSearchEngine {
  prepareText(source: string, signal?: AbortSignal): Promise<ArtifactSearchPreparedText>;
  occurrencesAsync(source: string, query: string, signal?: AbortSignal): Promise<Array<{ start: number; end: number }>>;
  occurrencesPreparedAsync(prepared: ArtifactSearchPreparedText, query: string, signal?: AbortSignal): Promise<Array<{ start: number; end: number }>>;
  search(root: Element | ShadowRoot, query: string, signal?: AbortSignal): Promise<ArtifactSearchMatch[]>;
  anchor(match: Range | ArtifactSearchMatch | undefined): ArtifactSearchAnchor | undefined;
  retained(matches: Range[] | ArtifactSearchMatch[], previous: ArtifactSearchAnchor | undefined): number;
  paint(matches: Range[] | ArtifactSearchMatch[], active: number, doc: Document): void;
  clear(): void;
  reveal(match: Range | ArtifactSearchMatch | undefined): void;
  observe(root: Element | ShadowRoot, changed: () => void): () => void;
}
export function createArtifactSearchEngine(exceptions: Record<string, string>): ArtifactSearchEngine;
export namespace createArtifactSearchEngine {
  /** Focus in these keeps its own Find and Escape: code editors, terminals, an editing view. */
  const nativeFindSelector: string;
  /** A page's own text fields. */
  const fieldSelector: string;
}

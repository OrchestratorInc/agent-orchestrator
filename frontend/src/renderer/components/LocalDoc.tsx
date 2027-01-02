import { lazy, Suspense, type ComponentProps } from "react";
import { LazyChunkBoundary } from "./LazyChunkBoundary";

const DocView = lazy(() => import("./DocView").then((module) => ({ default: module.DocView })));

/** A Markdown file in the document editor, which loads with the first one opened. */
export function LocalDoc(props: ComponentProps<typeof DocView>) {
	return (
		<LazyChunkBoundary>
			<div className="ao-markdown-writable">
				<Suspense fallback={props.children}>
					<DocView {...props} />
				</Suspense>
			</div>
		</LazyChunkBoundary>
	);
}

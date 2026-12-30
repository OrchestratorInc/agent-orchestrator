import { lazy, Suspense, type ComponentProps } from "react";
import { LazyChunkBoundary } from "./LazyChunkBoundary";

const DocView = lazy(() => import("./DocView").then((module) => ({ default: module.DocView })));

/** A document in its editor, which loads with the first one opened. */
export function LocalDoc(props: ComponentProps<typeof DocView>) {
	return (
		<LazyChunkBoundary>
			<Suspense fallback={null}>
				<DocView {...props} />
			</Suspense>
		</LazyChunkBoundary>
	);
}

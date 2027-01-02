import type { ReactNode } from "react";
import { useSharedMoreArtifacts } from "../hooks/useMoreArtifacts";
import { artifactView, type ArtifactView } from "../lib/artifact-view";
import type { ArtifactRow } from "../lib/artifacts";

type Draw = (view: ArtifactView | undefined) => ReactNode;

/** Draws with the view the artifact opens in. Only a card whose type has one follows the setting. */
export function WithArtifactView({ row, children }: { row: ArtifactRow; children: Draw }) {
	const view = artifactView(row);
	return view ? <SwitchedView draw={children} view={view} /> : children(undefined);
}

function SwitchedView({ draw, view }: { draw: Draw; view: ArtifactView }) {
	return draw(useSharedMoreArtifacts() ? view : undefined);
}

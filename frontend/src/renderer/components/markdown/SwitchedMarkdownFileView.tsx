import type { ComponentProps } from "react";
import { useSharedMoreArtifacts } from "../../hooks/useMoreArtifacts";
import { MarkdownFileView } from "./MarkdownFileView";

/** A Markdown file that has the look of a document while More Artifacts is on. */
export function SwitchedMarkdownFileView(props: Omit<ComponentProps<typeof MarkdownFileView>, "documentLook">) {
	return <MarkdownFileView {...props} documentLook={useSharedMoreArtifacts()} />;
}

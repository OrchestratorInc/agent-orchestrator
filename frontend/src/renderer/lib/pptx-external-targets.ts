import type { PptxFiles } from "@aiden0z/pptx-renderer";

/** Whether a relationship's target is outside the file: another host, a local path, a protocol-relative URL. */
function leavesFile(target: string): boolean {
	return /^\s*([a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(target);
}

/**
 * A part's relationships without the images, media and other resources it
 * takes from outside the file, which the renderer would load as soon as a
 * slide draws. Hyperlinks stay: they are only followed on a click.
 */
export function withoutExternalRelationships(xml: string): string {
	const document = new DOMParser().parseFromString(xml, "application/xml");
	// A part that does not parse has no relationships the renderer can use either.
	if (document.querySelector("parsererror")) return "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"/>";
	let removed = false;
	for (const relationship of Array.from(document.getElementsByTagNameNS("*", "Relationship"))) {
		if (/\/hyperlink$/.test(relationship.getAttribute("Type") ?? "")) continue;
		if (relationship.getAttribute("TargetMode")?.toLowerCase() !== "external" && !leavesFile(relationship.getAttribute("Target") ?? "")) continue;
		relationship.remove();
		removed = true;
	}
	return removed ? new XMLSerializer().serializeToString(document) : xml;
}

function cleaned(parts: Map<string, string>): Map<string, string> {
	return new Map(Array.from(parts, ([name, xml]) => [name, withoutExternalRelationships(xml)]));
}

export function withoutExternalTargets(files: PptxFiles): PptxFiles {
	return {
		...files,
		chartRels: files.chartRels && cleaned(files.chartRels),
		presentationRels: withoutExternalRelationships(files.presentationRels),
		slideLayoutRels: cleaned(files.slideLayoutRels),
		slideMasterRels: cleaned(files.slideMasterRels),
		slideRels: cleaned(files.slideRels),
	};
}

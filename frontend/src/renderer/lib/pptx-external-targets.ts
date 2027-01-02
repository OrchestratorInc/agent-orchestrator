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

const COLORS = ["srgbClr", "sysClr", "schemeClr", "prstClr"];
/** A color's value: hex digits or a name. */
const PLAIN_COLOR = /^#?[A-Za-z0-9]*$/;
/** A color whose attributes are not all plainly written as that. */
const OTHER_COLOR = new RegExp(`<(?:[^\\s<>/:]+:)?(?:${COLORS.join("|")})(?=[\\s/>])(?!(?:\\s+[\\w:.-]+\\s*=\\s*(?:"#?[A-Za-z0-9]*"|'#?[A-Za-z0-9]*'))*\\s*/?>)`);

/**
 * A part with any color that is not hex digits or a name made black. The
 * renderer puts a color into a CSS background as it is written, where a
 * url() in it would be loaded. Only a part with a color written some other
 * way, or with entities that could hide one, is parsed to look.
 */
export function withPlainColors(xml: string): string {
	if (!xml.includes("<!DOCTYPE") && !OTHER_COLOR.test(xml)) return xml;
	const document = new DOMParser().parseFromString(xml, "application/xml");
	// The renderer cannot read a part that does not parse either.
	if (document.querySelector("parsererror")) return xml;
	for (const color of document.querySelectorAll(COLORS.join())) {
		for (const attribute of color.attributes) {
			if ((attribute.localName === "val" || attribute.localName === "lastClr") && !PLAIN_COLOR.test(attribute.value)) attribute.value = "000000";
		}
	}
	return new XMLSerializer().serializeToString(document);
}

function cleaned(parts: Map<string, string>, clean = withoutExternalRelationships): Map<string, string> {
	return new Map(Array.from(parts, ([name, xml]) => [name, clean(xml)]));
}

/** The presentation with nothing in it that loads from outside the file as it draws. */
export function withoutExternalTargets(files: PptxFiles): PptxFiles {
	return {
		...files,
		chartColors: cleaned(files.chartColors, withPlainColors),
		charts: cleaned(files.charts, withPlainColors),
		chartStyles: cleaned(files.chartStyles, withPlainColors),
		diagramDrawings: cleaned(files.diagramDrawings, withPlainColors),
		presentation: withPlainColors(files.presentation),
		slideLayouts: cleaned(files.slideLayouts, withPlainColors),
		slideMasters: cleaned(files.slideMasters, withPlainColors),
		slides: cleaned(files.slides, withPlainColors),
		tableStyles: files.tableStyles && withPlainColors(files.tableStyles),
		themeOverrides: files.themeOverrides && cleaned(files.themeOverrides, withPlainColors),
		themes: cleaned(files.themes, withPlainColors),
		chartRels: files.chartRels && cleaned(files.chartRels),
		presentationRels: withoutExternalRelationships(files.presentationRels),
		slideLayoutRels: cleaned(files.slideLayoutRels),
		slideMasterRels: cleaned(files.slideMasterRels),
		slideRels: cleaned(files.slideRels),
	};
}

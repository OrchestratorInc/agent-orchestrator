export type FormatKind = "general" | "number" | "currency" | "percent" | "date";

/** The number format each choice writes; none for a value shown as typed. */
export const FORMATS: Readonly<Record<FormatKind, string | undefined>> = {
	general: undefined,
	number: "#,##0.00",
	currency: "$#,##0.00",
	percent: "0.00%",
	date: "yyyy-mm-dd",
};

export function formatKind(format: string): FormatKind {
	const plain = format.replace(/"[^"]*"|\\./g, "");
	if (!plain || /^general$/i.test(plain)) return "general";
	if (plain.includes("%")) return "percent";
	if (/[$€£¥₹]/.test(format)) return "currency";
	return /[ymdhs]/i.test(plain.replace(/\[[^\]]*\]/g, "")) ? "date" : "number";
}

/** The format with one decimal more or fewer in each of its parts, or null when it has no digits to change. */
export function changeDecimals(format: string, by: 1 | -1): string | null {
	const kind = formatKind(format);
	if (kind === "date") return null;
	const base = kind === "general" ? "0" : format;
	// Quoted, escaped and bracketed text blanked out, at its own length.
	const digits = base.replace(/"[^"]*"|[\\_*].|\[[^\]]*\]/g, (text) => " ".repeat(text.length));
	let from = 0;
	const next = digits.split(";").map((shown) => {
		const part = base.slice(from, from + shown.length);
		from += shown.length + 1;
		const decimals = /\.0+/.exec(shown);
		if (decimals) {
			const end = decimals.index + decimals[0].length;
			if (by > 0) return `${part.slice(0, end)}0${part.slice(end)}`;
			return part.slice(0, decimals[0].length > 2 ? end - 1 : decimals.index) + part.slice(end);
		}
		const last = shown.lastIndexOf("0");
		return by > 0 && last >= 0 ? `${part.slice(0, last + 1)}.0${part.slice(last + 1)}` : part;
	}).join(";");
	return next === base ? null : next;
}

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { readSlideRange } from "../lib/slide-deck";
import { slideNotes } from "../lib/slide-notes";
import { ConfirmDialog } from "./ConfirmDialog";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { RadioGroup, RadioGroupItem } from "./ui/radio-group";

type Which = "all" | "current" | "some";

/** Which slides go into the deck's PDF, and whether their notes do. */
export function SlideExportDialog({ file, index, name, onClose, page, slides }: { file: { url: string; content: string } | null; index: number; name: string; onClose: () => void; page: string; slides: readonly string[] }) {
	const { t } = useTranslation();
	const id = useId();
	const [which, setWhich] = useState<Which>("all");
	const [range, setRange] = useState("");
	const [notes, setNotes] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const hasNotes = slides.some((slide) => slideNotes(slide) !== "");
	const wanted = which === "all" ? slides.map((_, i) => i) : which === "current" ? [index] : readSlideRange(range, slides.length);

	const save = async () => {
		if (!wanted || !file) return;
		setBusy(true);
		setError(null);
		try {
			const saved = await aoBridge.slides.exportPdf({
				file,
				name,
				page,
				slides: wanted.map((at) => {
					const html = notes ? slideNotes(slides[at]!) : "";
					return html ? { index: at, notes: { title: t("artifacts.slides.notes.item", { number: at + 1 }), html } } : { index: at };
				}),
			});
			if (saved) onClose();
		} catch {
			setError(t("artifacts.slides.pdf.failed"));
		} finally {
			setBusy(false);
		}
	};
	const choices: { value: Which; label: string }[] = [
		{ value: "all", label: t("artifacts.slides.pdf.all", { total: slides.length }) },
		{ value: "current", label: t("artifacts.slides.pdf.current", { number: index + 1 }) },
		{ value: "some", label: t("artifacts.slides.pdf.some") },
	];
	return (
		<ConfirmDialog
			busy={busy}
			busyLabel={t("artifacts.slides.pdf.busy")}
			confirmDisabled={!wanted || !file}
			confirmLabel={t("artifacts.slides.pdf.export")}
			description={t("artifacts.slides.pdf.description")}
			error={error}
			onConfirm={() => void save()}
			onOpenChange={(open) => { if (!open) onClose(); }}
			open
			title={t("artifacts.slides.pdf.title")}
		>
			<RadioGroup aria-label={t("artifacts.slides.pdf.which")} disabled={busy} onValueChange={(value) => setWhich(value as Which)} value={which}>
				{choices.map(({ label, value }) => (
					<label className="flex items-center gap-2 text-sm text-foreground" htmlFor={`${id}-${value}`} key={value}>
						<RadioGroupItem id={`${id}-${value}`} value={value} />
						{label}
					</label>
				))}
			</RadioGroup>
			{which === "some" ? (
				<Input
					aria-invalid={range.trim() !== "" && !wanted ? true : undefined}
					aria-label={t("artifacts.slides.pdf.range")}
					autoFocus
					disabled={busy}
					onChange={(event) => setRange(event.target.value)}
					placeholder={t("artifacts.slides.pdf.rangeExample")}
					value={range}
				/>
			) : null}
			{hasNotes ? (
				<label className="flex items-center gap-2 text-sm text-foreground" htmlFor={`${id}-notes`}>
					<Checkbox checked={notes} disabled={busy} id={`${id}-notes`} onCheckedChange={(checked) => setNotes(checked === true)} />
					{t("artifacts.slides.pdf.notes")}
				</label>
			) : null}
		</ConfirmDialog>
	);
}

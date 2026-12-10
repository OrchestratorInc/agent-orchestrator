import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "@/components/app-icons";
import type { CloudSharePageFiles } from "../../../../shared/cloud-share";
import { cn } from "../../../lib/utils";
import { Pressable } from "../../ui/pressable";

/**
 * What a published page left out of the files it uses: a sentence that says
 * how many, which opens to name each file as the page writes it and why it was
 * left out. A main process that names none shows the sentence alone.
 */
export function SkippedPageFiles({ files }: { files: CloudSharePageFiles }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const listId = useId();
	const sentence = [
		t("artifacts.share.pageFiles.skipped", { count: files.skipped }),
		files.hostOutdated ? t("artifacts.share.pageFiles.hostOutdated") : "",
	].filter(Boolean).join(" ");
	const left = files.left ?? [];
	if (left.length === 0) return <p role="status" className="mt-1.5 text-caption text-muted-foreground">{sentence}</p>;
	const more = files.skipped - left.length;
	return (
		<div role="status" className="mt-1.5" data-share-skipped-files="">
			<Pressable
				aria-controls={open ? listId : undefined}
				aria-expanded={open}
				className="flex w-full min-w-0 items-start gap-1 rounded-sm text-caption text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronDown aria-hidden="true" className={cn("mt-0.5 size-icon-sm shrink-0", open ? "rotate-0" : "-rotate-90")} />
				<span>{sentence}</span>
			</Pressable>
			{open ? (
				<ul className="mt-1 max-h-40 divide-y divide-border overflow-y-auto pl-4.5 text-caption" id={listId}>
					{left.map((skip, index) => (
						<li className="flex min-w-0 items-baseline justify-between gap-3 py-1" key={`${index}:${skip.reference}`}>
							<span className="min-w-0 truncate text-foreground" title={skip.reference}>{skip.reference}</span>
							<span className="shrink-0 text-muted-foreground">{t(`artifacts.share.pageFiles.reason.${skip.reason}`)}</span>
						</li>
					))}
					{more > 0 ? <li className="py-1 text-muted-foreground">{t("artifacts.share.pageFiles.more", { count: more })}</li> : null}
				</ul>
			) : null}
		</div>
	);
}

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
	const sentence = [
		t("artifacts.share.pageFiles.skipped", { count: files.skipped }),
		files.hostOutdated ? t("artifacts.share.pageFiles.hostOutdated") : "",
	].filter(Boolean).join(" ");
	const left = files.left ?? [];
	return (
		<PageFilesDisclosure
			data={{ "data-share-skipped-files": "" }}
			items={left.map((skip) => ({ name: skip.reference, detail: t(`artifacts.share.pageFiles.reason.${skip.reason}`) }))}
			more={files.skipped - left.length}
			sentence={sentence}
		/>
	);
}

/**
 * The files a published page included from outside its own folder: a
 * sentence that says how many, which opens to name each by its path in the
 * session's artifacts, so the person sees what went beyond the folder.
 */
export function OutsidePageFiles({ outside }: { outside: NonNullable<CloudSharePageFiles["outside"]> }) {
	const { t } = useTranslation();
	return (
		<PageFilesDisclosure
			data={{ "data-share-outside-files": "" }}
			items={outside.files.map((name) => ({ name }))}
			more={outside.count - outside.files.length}
			sentence={t("artifacts.share.pageFiles.outside", { count: outside.count })}
		/>
	);
}

/**
 * The libraries, fonts and images a published page loads from CDNs that were
 * copied into its link: a sentence that says how many and from which sites,
 * which opens to name each by the URL it was copied from.
 */
export function LibraryPageFiles({ libraries }: { libraries: NonNullable<CloudSharePageFiles["libraries"]> }) {
	const { t } = useTranslation();
	return (
		<PageFilesDisclosure
			data={{ "data-share-library-files": "" }}
			items={libraries.files.map((name) => ({ name }))}
			more={libraries.count - libraries.files.length}
			sentence={t("artifacts.share.pageFiles.libraries", { count: libraries.count, hosts: libraries.hosts.join(", ") })}
		/>
	);
}

/**
 * The files a published page links to with <a download>, which its link
 * saves under their names when clicked: a sentence that says how many, which
 * opens to name each by its path in the session's artifacts.
 */
export function DownloadPageFiles({ downloads }: { downloads: NonNullable<CloudSharePageFiles["downloads"]> }) {
	const { t } = useTranslation();
	return (
		<PageFilesDisclosure
			data={{ "data-share-download-files": "" }}
			items={downloads.files.map((name) => ({ name }))}
			more={downloads.count - downloads.files.length}
			sentence={t("artifacts.share.pageFiles.downloads", { count: downloads.count })}
		/>
	);
}

/**
 * The videos a published page includes in a codec some browsers can't play
 * (HEVC or ProRes): a sentence that says how many and what to do, which
 * opens to name each by its path in the session's artifacts.
 */
export function LimitedVideoPageFiles({ videos }: { videos: NonNullable<CloudSharePageFiles["limitedVideos"]> }) {
	const { t } = useTranslation();
	return (
		<PageFilesDisclosure
			data={{ "data-share-limited-videos": "" }}
			items={videos.files.map((name) => ({ name }))}
			more={videos.count - videos.files.length}
			sentence={t("artifacts.share.pageFiles.limitedVideos", { count: videos.count })}
		/>
	);
}

/** A sentence about some of a page's files, which opens to list them; with none listed, the sentence alone. */
function PageFilesDisclosure({ sentence, items, more, data }: {
	sentence: string;
	items: Array<{ name: string; detail?: string }>;
	more: number;
	data: Record<`data-${string}`, string>;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const listId = useId();
	if (items.length === 0) return <p role="status" className="mt-1.5 text-caption text-muted-foreground" {...data}>{sentence}</p>;
	return (
		<div role="status" className="mt-1.5" {...data}>
			<Pressable
				aria-controls={open ? listId : undefined}
				aria-expanded={open}
				className="flex w-full min-w-0 items-start gap-1 rounded-sm text-caption text-muted-foreground transition-colors hover:text-foreground focus-visible:bg-interactive-hover focus-visible:text-foreground"
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronDown aria-hidden="true" className={cn("mt-0.5 size-icon-sm shrink-0", open ? "rotate-0" : "-rotate-90")} />
				<span>{sentence}</span>
			</Pressable>
			{open ? (
				<ul className="mt-1 max-h-40 divide-y divide-border overflow-y-auto pl-4.5 text-caption" id={listId}>
					{items.map((item, index) => (
						<li className="flex min-w-0 items-baseline justify-between gap-3 py-1" key={`${index}:${item.name}`}>
							<span className="min-w-0 truncate text-foreground" title={item.name}>{item.name}</span>
							{item.detail ? <span className="shrink-0 text-muted-foreground">{item.detail}</span> : null}
						</li>
					))}
					{more > 0 ? <li className="py-1 text-muted-foreground">{t("artifacts.share.pageFiles.more", { count: more })}</li> : null}
				</ul>
			) : null}
		</div>
	);
}

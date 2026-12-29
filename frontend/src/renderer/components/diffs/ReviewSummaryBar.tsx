import { useEffect, useId, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ExternalLink, MessageSquare } from "@/components/app-icons";
import type { WorkspaceFileSummary } from "../../hooks/useSessionWorkspaceFiles";
import { threadExcerpt, threadLocation, type DiffThread } from "../../lib/diff-threads";
import { cn } from "../../lib/utils";
import { statusLabel, statusTone } from "../../lib/workspace-file-status";
import { PRAvatar } from "../PRComments";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";

/**
 * One quiet line over the review: how far through the files you are, opening to
 * the list of them, and the PR's open comments to jump between. Beside the
 * changed-files tree (`rail`) the tree is the list, so the line only counts.
 */
export function ReviewSummaryBar({ elsewhere, files, listOpen, onListOpenChange, onPickFile, onPickThread, onToggleViewed, pager, placed, rail = false, threads, trailing, viewed }: {
	/** Picking the thread opens it on the provider: no view here can draw it. */
	elsewhere: (entry: DiffThread) => boolean;
	files: readonly WorkspaceFileSummary[];
	listOpen: boolean;
	onListOpenChange: (open: boolean) => void;
	onPickFile: (path: string) => void;
	onPickThread: (entry: DiffThread) => void;
	onToggleViewed: (file: WorkspaceFileSummary, viewed: boolean) => void;
	pager?: ReactNode;
	/** The thread is drawn on its line in this review. */
	placed: (entry: DiffThread) => boolean;
	rail?: boolean;
	threads: readonly DiffThread[];
	/** The file filter, at the end of the line. */
	trailing?: ReactNode;
	viewed: ReadonlySet<string>;
}) {
	const { t } = useTranslation();
	const listId = useId();
	const done = files.filter((file) => viewed.has(file.path)).length;
	const barRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const closeList = () => {
		triggerRef.current?.focus();
		onListOpenChange(false);
	};
	const listShown = listOpen && !rail;
	useEffect(() => {
		if (!listShown) return;
		const close = (event: PointerEvent) => {
			if (event.target instanceof Node && !barRef.current?.contains(event.target)) onListOpenChange(false);
		};
		document.addEventListener("pointerdown", close);
		return () => document.removeEventListener("pointerdown", close);
	}, [listShown, onListOpenChange]);
	const progress = <span className="truncate tabular-nums">{t("files.reviewProgress", { viewed: done, total: files.length })}</span>;
	const openByPath = new Map<string, number>();
	for (const entry of threads) if (entry.thread.path && placed(entry)) openByPath.set(entry.thread.path, (openByPath.get(entry.thread.path) ?? 0) + 1);
	return (
		<div
			className={cn("@container/summary relative z-20 shrink-0 text-xs", !rail && "border-b border-border/70")}
			data-testid="review-summary"
			onKeyDown={listShown ? (event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				closeList();
			} : undefined}
			ref={barRef}
		>
			<div className={cn("flex min-h-8 min-w-0 items-center gap-2 pl-3 pr-1.5", rail && "flex-wrap pr-3")}>
				{rail ? <span className="flex min-w-0 items-center text-muted-foreground">{progress}</span> : (
					<Pressable
						aria-controls={listOpen ? listId : undefined}
						aria-expanded={listOpen}
						className="flex min-w-0 items-center gap-1.5 rounded-sm text-muted-foreground hover:text-foreground"
						onClick={() => onListOpenChange(!listOpen)}
						ref={triggerRef}
					>
						<ChevronRight aria-hidden="true" className={cn("size-icon-sm shrink-0 transition-transform duration-normal motion-reduce:transition-none", listOpen && "rotate-90")} />
						{progress}
					</Pressable>
				)}
				<span aria-hidden="true" className={cn("h-1 overflow-hidden rounded-full bg-muted", rail ? "min-w-16 flex-1" : "w-16 shrink-0", !rail && (pager ? "@max-[34rem]/summary:hidden" : "@max-[24rem]/summary:hidden"))}>
					<span className="block h-full rounded-full bg-success transition-[width] duration-moderate motion-reduce:transition-none" style={{ width: `${files.length > 0 ? (done / files.length) * 100 : 0}%` }} />
				</span>
				{rail ? null : <span className="flex-1" />}
				{pager}
				{threads.length > 0 ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button className="h-6 shrink-0 gap-1.5 px-1.5 text-xs text-muted-foreground" size="sm" type="button" variant="quiet">
								<MessageSquare aria-hidden="true" className="size-icon-sm" />
								{t("files.openComments", { count: threads.length })}
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="max-h-80 w-80 max-w-[calc(100vw-1rem)] overflow-y-auto">
							{threads.map((entry) => {
								const first = entry.thread.comments[0];
								const outside = elsewhere(entry);
								return (
									<DropdownMenuItem className="h-auto items-start gap-2 py-1.5" key={entry.key} onSelect={() => onPickThread(entry)}>
										<PRAvatar bot={first?.isBot} name={first?.author ?? ""} size="sm" />
										<span className="flex min-w-0 flex-1 flex-col gap-0.5">
											<span className="flex min-w-0 items-center gap-1.5">
												<span className="min-w-0 truncate font-mono text-caption text-muted-foreground">{threadLocation(entry.thread) || t("pr.comments.general")}</span>
												{!outside ? null : (
													<span className="ml-auto inline-flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
														{t("files.commentNotInView")}
														<ExternalLink aria-hidden="true" className="size-icon-xs!" />
													</span>
												)}
											</span>
											<span className="truncate text-foreground">{threadExcerpt(first?.body ?? "")}</span>
										</span>
									</DropdownMenuItem>
								);
							})}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
				{trailing}
			</div>
			{listShown ? (
				<ul aria-label={t("files.changedFiles")} className="board-scrollbar absolute inset-x-1.5 top-full m-0 mt-1 max-h-60 list-none overflow-y-auto rounded-(--radius-overlay) border border-(--color-border-overlay) bg-overlay p-1.25 shadow-(--shadow-popover)" id={listId}>
					{files.map((file) => {
						const name = file.path.split("/").pop() ?? file.path;
						const isViewed = viewed.has(file.path);
						const open = openByPath.get(file.path) ?? 0;
						return (
							<li className="flex h-7 min-w-0 items-center gap-2 rounded-(--radius-overlay-row) px-2 hover:bg-interactive-hover" key={file.path}>
								<Checkbox
									aria-label={t(isViewed ? "files.markUnviewed" : "files.markViewed", { file: file.path })}
									checked={isViewed}
									className="size-3.5 border border-muted-foreground/70 bg-transparent data-[state=checked]:border-foreground data-[state=checked]:bg-foreground data-[state=checked]:text-on-foreground"
									onCheckedChange={(checked) => onToggleViewed(file, checked === true)}
								/>
								<Pressable className={cn("flex h-full min-w-0 flex-1 items-center gap-1.5 focus-visible:underline", isViewed && "opacity-60")} onClick={() => { closeList(); onPickFile(file.path); }} title={file.path}>
									<WorkspaceEntryIcon className="size-icon-sm shrink-0" kind="file" name={name} />
									<span className="flex min-w-0 items-baseline">
										{file.path.includes("/") ? <span className="min-w-0 truncate text-muted-foreground">{file.path.slice(0, file.path.lastIndexOf("/") + 1)}</span> : null}
										<span className="max-w-full shrink-0 truncate text-foreground">{name}</span>
									</span>
									<span className={cn("shrink-0 text-caption font-semibold", statusTone[file.status])}>{statusLabel[file.status]}</span>
									{open > 0 ? <span className="inline-flex shrink-0 items-center gap-0.5 text-caption tabular-nums text-muted-foreground"><MessageSquare aria-hidden="true" className="size-icon-xs" />{open}</span> : null}
								</Pressable>
								<span className="flex shrink-0 items-baseline gap-1.5 tabular-nums">
									<span className="text-success">+{file.additions}</span>
									<span className="text-error">−{file.deletions}</span>
								</span>
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}

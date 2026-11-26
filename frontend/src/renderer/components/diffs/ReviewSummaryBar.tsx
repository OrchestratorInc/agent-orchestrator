import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, ExternalLink, MessageSquare } from "@/components/app-icons";
import type { WorkspaceFileSummary } from "../../hooks/useSessionWorkspaceFiles";
import { threadLocation, type DiffThread } from "../../lib/diff-threads";
import { cn } from "../../lib/utils";
import { statusLabel, statusTone } from "../../lib/workspace-file-status";
import { PRAvatar } from "../PRComments";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";

/** A thread's words on one line, without the markdown that would be noise there. */
function excerpt(body: string): string {
	return body
		.replace(/<!--[\s\S]*?(-->|$)/g, "")
		.replace(/```[\s\S]*?(```|$)/g, " ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]+>/g, " ")
		.replace(/[*_`>#]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * One quiet line over the review: how far through the files you are, opening to
 * the list of them, and the PR's open comments to jump between.
 */
export function ReviewSummaryBar({ elsewhere, files, listOpen, onListOpenChange, onPickFile, onPickThread, onToggleViewed, placed, threads, viewed }: {
	/** Picking the thread opens it on the provider: no view here can draw it. */
	elsewhere: (entry: DiffThread) => boolean;
	files: readonly WorkspaceFileSummary[];
	listOpen: boolean;
	onListOpenChange: (open: boolean) => void;
	onPickFile: (path: string) => void;
	onPickThread: (entry: DiffThread) => void;
	onToggleViewed: (file: WorkspaceFileSummary, viewed: boolean) => void;
	/** The thread is drawn on its line in this review. */
	placed: (entry: DiffThread) => boolean;
	threads: readonly DiffThread[];
	viewed: ReadonlySet<string>;
}) {
	const { t } = useTranslation();
	const listId = useId();
	const done = files.filter((file) => viewed.has(file.path)).length;
	const openByPath = new Map<string, number>();
	for (const entry of threads) if (entry.thread.path && placed(entry)) openByPath.set(entry.thread.path, (openByPath.get(entry.thread.path) ?? 0) + 1);
	return (
		<div className="shrink-0 border-b border-border/70 text-xs" data-testid="review-summary">
			<div className="flex h-8 min-w-0 items-center gap-2 pl-3 pr-1.5">
				<Pressable
					aria-controls={listOpen ? listId : undefined}
					aria-expanded={listOpen}
					className="flex min-w-0 items-center gap-1.5 rounded-sm text-muted-foreground hover:text-foreground"
					onClick={() => onListOpenChange(!listOpen)}
				>
					<ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none", listOpen && "rotate-90")} />
					<span className="truncate tabular-nums">{t("files.reviewProgress", { viewed: done, total: files.length })}</span>
				</Pressable>
				<span aria-hidden="true" className="h-1 w-16 shrink-0 overflow-hidden rounded-full bg-muted">
					<span className="block h-full rounded-full bg-success transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${files.length > 0 ? (done / files.length) * 100 : 0}%` }} />
				</span>
				<span className="flex-1" />
				{threads.length > 0 ? (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button className="h-6 gap-1.5 px-1.5 text-xs text-muted-foreground" size="sm" type="button" variant="quiet">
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
												<span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{threadLocation(entry.thread) || t("pr.comments.general")}</span>
												{!outside ? null : (
													<span className="ml-auto inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
														{t("files.commentNotInView")}
														<ExternalLink aria-hidden="true" className="size-3!" />
													</span>
												)}
											</span>
											<span className="truncate text-foreground">{excerpt(first?.body ?? "")}</span>
										</span>
									</DropdownMenuItem>
								);
							})}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
			{listOpen ? (
				<ul aria-label={t("files.changedFiles")} className="board-scrollbar m-0 max-h-44 list-none overflow-y-auto p-0 pb-1.5" id={listId}>
					{files.map((file) => {
						const name = file.path.split("/").pop() ?? file.path;
						const isViewed = viewed.has(file.path);
						const open = openByPath.get(file.path) ?? 0;
						return (
							<li className="flex h-7 min-w-0 items-center gap-2 pl-3 pr-3 hover:bg-interactive-hover/40" key={file.path}>
								<Checkbox
									aria-label={t(isViewed ? "files.markUnviewed" : "files.markViewed", { file: file.path })}
									checked={isViewed}
									className="size-3.5 border border-muted-foreground/70 bg-transparent data-[state=checked]:border-foreground data-[state=checked]:bg-foreground data-[state=checked]:text-on-foreground"
									onCheckedChange={(checked) => onToggleViewed(file, checked === true)}
								/>
								<Pressable className={cn("flex h-full min-w-0 flex-1 items-center gap-1.5 focus-visible:underline", isViewed && "opacity-60")} onClick={() => onPickFile(file.path)} title={file.path}>
									<WorkspaceEntryIcon className="size-icon-md shrink-0" kind="file" name={name} />
									<span className="flex min-w-0 items-baseline">
										{file.path.includes("/") ? <span className="min-w-0 truncate text-muted-foreground">{file.path.slice(0, file.path.lastIndexOf("/") + 1)}</span> : null}
										<span className="max-w-full shrink-0 truncate text-foreground">{name}</span>
									</span>
									<span className={cn("shrink-0 text-2xs font-semibold", statusTone[file.status])}>{statusLabel[file.status]}</span>
									{open > 0 ? <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs tabular-nums text-muted-foreground"><MessageSquare aria-hidden="true" className="size-3" />{open}</span> : null}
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

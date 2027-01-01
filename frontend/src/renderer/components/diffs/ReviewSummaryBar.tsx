import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, MessageSquare } from "@/components/app-icons";
import type { WorkspaceFileSummary } from "../../hooks/useSessionWorkspaceFiles";
import { threadExcerpt, threadLocation, type DiffThread } from "../../lib/diff-threads";
import { cn } from "../../lib/utils";
import { PRAvatar } from "../PRComments";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

/**
 * One quiet line over the review: how far through the files you are, and the
 * PR's open comments to jump between.
 */
export function ReviewSummaryBar({ elsewhere, files, onPickThread, rail = false, threads, trailing, viewed }: {
	/** Picking the thread opens it on the provider: no view here can draw it. */
	elsewhere: (entry: DiffThread) => boolean;
	files: readonly WorkspaceFileSummary[];
	onPickThread: (entry: DiffThread) => void;
	rail?: boolean;
	threads: readonly DiffThread[];
	/** The file filter, at the end of the line. */
	trailing?: ReactNode;
	viewed: ReadonlySet<string>;
}) {
	const { t } = useTranslation();
	const done = files.filter((file) => viewed.has(file.path)).length;
	return (
		<div className={cn("@container/summary shrink-0 text-xs", !rail && "border-b border-border/70")} data-testid="review-summary">
			<div className={cn("flex min-h-8 min-w-0 items-center gap-2 pl-3 pr-1.5", rail && "flex-wrap pr-3")}>
				<span className="min-w-0 truncate tabular-nums text-muted-foreground">{t("files.reviewProgress", { viewed: done, total: files.length })}</span>
				<span aria-hidden="true" className={cn("h-1 overflow-hidden rounded-full bg-muted", rail ? "min-w-16 flex-1" : "w-16 shrink-0 @max-[24rem]/summary:hidden")}>
					<span className="block h-full rounded-full bg-success transition-[width] duration-moderate motion-reduce:transition-none" style={{ width: `${files.length > 0 ? (done / files.length) * 100 : 0}%` }} />
				</span>
				{rail ? null : <span className="flex-1" />}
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
		</div>
	);
}

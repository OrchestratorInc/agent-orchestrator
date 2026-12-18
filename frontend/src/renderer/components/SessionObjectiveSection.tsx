import { useState, type FormEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { ChevronDown, CircleAlert, ListChecks, Pencil, Plus, X } from "@/components/app-icons";
import { EASE_OUT, MOTION_S, SHELL_SPRING } from "@/lib/motion";
import {
	useSessionObjective,
	useUpdateObjectiveCriterion,
	useUpsertSessionObjective,
	type SessionObjective,
	type SessionObjectiveCriterion,
} from "../hooks/useSessionObjective";
import { cn } from "../lib/utils";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Pressable } from "./ui/pressable";

type CriterionDraft = {
	id: string;
	text: string;
};

const RING = 2 * Math.PI * 6;
const BODY_SPRING = { type: "spring", ...SHELL_SPRING } as const;

export function SessionObjectiveSection({
	session,
	hostId,
	orchestrator,
}: {
	session: WorkspaceSession;
	hostId?: string;
	orchestrator: boolean;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const enabled = orchestrator && !session.cloud && session.workspaceId !== STANDALONE_WORKSPACE_ID;
	const { data: objective } = useSessionObjective(session.id, hostId, enabled);
	const upsert = useUpsertSessionObjective(session.id, hostId);
	const updateCriterion = useUpdateObjectiveCriterion(session.id, hostId);
	const [expanded, setExpanded] = useState(true);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [dialogVersion, setDialogVersion] = useState(0);

	if (!enabled) return null;

	const openDialog = () => {
		setDialogVersion((v) => v + 1);
		setDialogOpen(true);
	};

	const toggleCriterion = (criterion: SessionObjectiveCriterion) => {
		if (!criterion.owned || updateCriterion.isPending) return;
		const nextStatus = criterion.status === "verified" ? "unverified" : "verified";
		updateCriterion.mutate({
			criterionId: criterion.id,
			body: {
				status: nextStatus,
				environment: nextStatus === "verified" ? (criterion.environment || "local") : "",
			},
		});
	};

	return (
		<>
			{objective ? (
				<section
					aria-label={objective.title}
					className="mt-1.5 overflow-hidden rounded-lg border border-border"
					data-testid="quick-details-objective"
				>
					<div className="group/plan flex h-9 min-w-0 items-center gap-1 pr-1.5">
						<Pressable
							aria-expanded={expanded}
							className="flex h-full min-w-0 flex-1 items-center gap-2.5 pl-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
							onClick={() => setExpanded((current) => !current)}
							type="button"
						>
							<ObjectiveProgress done={objective.verifiedCount} total={objective.totalCount} />
							<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={objective.title}>
								{objective.title}
							</span>
							<span
								className="shrink-0 text-xs tabular-nums text-muted-foreground"
								data-testid="quick-details-objective-meta"
								title={t("objective.versionProgress", {
									version: objective.version,
									verified: objective.verifiedCount,
									total: objective.totalCount,
								})}
							>
								{objective.verifiedCount}/{objective.totalCount}
							</span>
							<ChevronDown
								aria-hidden="true"
								className={cn(
									"size-icon-sm shrink-0 text-passive transition-[transform,color] duration-moderate ease-out group-hover/plan:text-foreground motion-reduce:transition-none",
									expanded && "rotate-180",
								)}
							/>
						</Pressable>
						<Button
							aria-label={t("objective.revise")}
							onClick={openDialog}
							size="icon-xs"
							type="button"
							variant="quiet"
						>
							<Pencil aria-hidden="true" className="size-icon-xs" />
						</Button>
					</div>

					<AnimatePresence initial={false}>
						{expanded ? (
							<motion.div
								animate={{ height: "auto", opacity: 1 }}
								className="overflow-hidden"
								exit={{ height: 0, opacity: 0 }}
								initial={{ height: 0, opacity: 0 }}
								key="objective-body"
								transition={
									reducedMotion
										? { duration: 0 }
										: { height: BODY_SPRING, opacity: { duration: MOTION_S.fast, ease: EASE_OUT } }
								}
							>
								<ol className="flex flex-col px-2.5 pb-2">
									{objective.criteria.map((criterion) => {
										const scopeTitle = criterion.owned
											? criterion.environment
												? t("objective.scopeOwnedEnv", { env: criterion.environment })
												: t("objective.scopeOwned")
											: t("objective.scopeParent");
										return (
											<li
												className="min-w-0"
												data-criterion-id={criterion.id}
												data-criterion-status={criterion.status}
												key={criterion.id}
											>
												<Pressable
													className={cn(
														"flex w-full min-w-0 items-start gap-2.5 rounded-sm py-0.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
														criterion.owned && "hover:bg-interactive-hover",
													)}
													disabled={!criterion.owned}
													onClick={() => toggleCriterion(criterion)}
													title={scopeTitle}
													type="button"
												>
													<CriterionMark status={criterion.status} />
													<span
														className={cn(
															"min-w-0 flex-1 text-xs leading-5 transition-colors duration-slow ease-out motion-reduce:transition-none",
															criterion.status === "verified" && "text-passive",
															criterion.status === "stale" && "text-foreground",
															criterion.status === "unverified" && (criterion.owned ? "text-foreground" : "text-muted-foreground"),
														)}
													>
														{criterion.text}
													</span>
												</Pressable>
											</li>
										);
									})}
								</ol>
							</motion.div>
						) : null}
					</AnimatePresence>
				</section>
			) : (
				<>
					<div className="mx-2 my-1.5 border-t border-border" />
					<Pressable
						className="group flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-interactive-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
						data-quick-details-row=""
						data-testid="quick-details-set-objective"
						onClick={openDialog}
						type="button"
					>
						<ListChecks aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground group-hover:text-foreground" />
						<span className="truncate">{t("objective.set")}</span>
					</Pressable>
				</>
			)}
			<ObjectiveDialog
				key={dialogVersion}
				objective={objective ?? null}
				onOpenChange={setDialogOpen}
				onSave={(input) => {
					upsert.mutate(input, {
						onSuccess: () => setDialogOpen(false),
					});
				}}
				open={dialogOpen}
				saving={upsert.isPending}
			/>
		</>
	);
}

function ObjectiveProgress({ done, total }: { done: number; total: number }) {
	const allDone = total > 0 && done === total;
	return (
		<span aria-hidden="true" className="relative grid size-icon-md shrink-0 place-items-center">
			<svg
				className={cn(
					"absolute size-icon-md -rotate-90 transition-[opacity,scale] duration-moderate ease-out motion-reduce:transition-none",
					allDone ? "scale-75 opacity-0" : "scale-100 opacity-100",
				)}
				viewBox="0 0 16 16"
			>
				<circle className="text-passive" cx="8" cy="8" fill="none" r="6" stroke="currentColor" strokeWidth="1.5" />
				<circle
					className={cn(
						"text-muted-foreground transition-[stroke-dashoffset,opacity] duration-slow ease-out motion-reduce:transition-none",
						done === 0 && "opacity-0",
					)}
					cx="8"
					cy="8"
					fill="none"
					r="6"
					stroke="currentColor"
					strokeDasharray={RING}
					strokeDashoffset={RING * (1 - (total ? done / total : 0))}
					strokeLinecap="round"
					strokeWidth="1.5"
				/>
			</svg>
			<svg
				className={cn(
					"absolute size-icon-md text-success transition-[opacity,scale] duration-moderate ease-out motion-reduce:transition-none",
					allDone ? "scale-100 opacity-100" : "scale-75 opacity-0",
				)}
				viewBox="0 0 16 16"
			>
				<circle cx="8" cy="8" fill="currentColor" r="7" />
				<path
					className="text-background"
					d="M5 8.3 7 10.3 11.1 6"
					fill="none"
					stroke="currentColor"
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeWidth="1.75"
				/>
			</svg>
		</span>
	);
}

function CriterionMark({ status }: { status: SessionObjectiveCriterion["status"] }) {
	if (status === "stale") {
		return (
			<span aria-hidden="true" className="flex h-5 w-4 shrink-0 items-center justify-center">
				<CircleAlert className="size-icon-sm text-warning" />
			</span>
		);
	}
	return (
		<span aria-hidden="true" className="flex h-5 w-4 shrink-0 items-center justify-center">
			<svg className="size-icon-sm overflow-visible" viewBox="0 0 16 16">
				<circle
					className={cn(
						"text-passive transition-opacity duration-moderate ease-out motion-reduce:transition-none",
						status === "unverified" ? "opacity-100" : "opacity-0",
					)}
					cx="8"
					cy="8"
					fill="none"
					r="6.75"
					stroke="currentColor"
					strokeWidth="1.25"
				/>
				<g
					className={cn(
						"transition-opacity duration-moderate ease-out motion-reduce:transition-none",
						status === "verified" ? "opacity-100" : "opacity-0",
					)}
				>
					<circle className="text-passive" cx="8" cy="8" fill="currentColor" r="7.5" />
					<path
						className="text-background dark:text-foreground transition-[stroke-dashoffset] delay-75 duration-slow ease-out motion-reduce:transition-none"
						d="M5 8.2 7.1 10.3 11 6.1"
						fill="none"
						pathLength={1}
						stroke="currentColor"
						strokeDasharray={1}
						strokeDashoffset={status === "verified" ? 0 : 1}
						strokeLinecap="round"
						strokeLinejoin="round"
						strokeWidth="1.75"
					/>
				</g>
			</svg>
		</span>
	);
}

function ObjectiveDialog({
	open,
	onOpenChange,
	objective,
	saving,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	objective: SessionObjective | null;
	saving: boolean;
	onSave: (input: { title: string; criteria: CriterionDraft[]; restrictions?: string; rationale?: string }) => void;
}) {
	const { t } = useTranslation();
	const [title, setTitle] = useState(objective?.title ?? "");
	const [restrictions, setRestrictions] = useState(objective?.restrictions ?? "");
	const [rationale, setRationale] = useState("");
	const [criteria, setCriteria] = useState<CriterionDraft[]>(() =>
		objective?.criteria.length
			? objective.criteria.map((c) => ({ id: c.id, text: c.text }))
			: [{ id: "", text: "" }],
	);

	const cleanedCriteria = criteria.filter((c) => c.text.trim() !== "");
	const canSubmit = title.trim() !== "" && cleanedCriteria.length > 0 && !saving;

	const handleSubmit = (event: FormEvent) => {
		event.preventDefault();
		if (!canSubmit) return;
		onSave({
			title: title.trim(),
			criteria: cleanedCriteria.map((c) => ({ id: c.id, text: c.text.trim() })),
			restrictions: restrictions.trim() || undefined,
			rationale: rationale.trim() || undefined,
		});
	};

	return (
		<Dialog onOpenChange={onOpenChange} open={open}>
			<DialogContent className="max-w-md" showCloseButton={false}>
				<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
					<DialogHeader>
						<DialogTitle>{objective ? t("objective.dialog.reviseTitle", { version: objective.version + 1 }) : t("objective.dialog.createTitle")}</DialogTitle>
						<DialogDescription>{t("objective.dialog.description")}</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="objective-title">{t("objective.dialog.titleLabel")}</Label>
						<Input
							id="objective-title"
							onChange={(event) => setTitle(event.target.value)}
							placeholder={t("objective.dialog.titlePlaceholder")}
							value={title}
						/>
					</div>

					<div className="flex flex-col gap-2">
						<div className="flex items-center justify-between gap-2">
							<Label>{t("objective.dialog.criteriaLabel")}</Label>
							<Button
								onClick={() => setCriteria((current) => [...current, { id: "", text: "" }])}
								size="xs"
								type="button"
								variant="quiet"
							>
								<Plus aria-hidden="true" className="size-icon-xs" />
								{t("objective.dialog.addCriterion")}
							</Button>
						</div>
						<div className="flex flex-col gap-1.5">
							{criteria.map((criterion, index) => (
								<div className="flex items-center gap-1.5" key={criterion.id || `new-${index}`}>
									<Input
										aria-label={t("objective.dialog.criterionIndex", { index: index + 1 })}
										onChange={(event) => {
											const next = event.target.value;
											setCriteria((current) => current.map((item, i) => (i === index ? { ...item, text: next } : item)));
										}}
										placeholder={t("objective.dialog.criterionPlaceholder")}
										value={criterion.text}
									/>
									{criteria.length > 1 ? (
										<Button
											aria-label={t("objective.dialog.removeCriterion")}
											onClick={() => setCriteria((current) => current.filter((_, i) => i !== index))}
											size="icon-xs"
											type="button"
											variant="quiet"
										>
											<X aria-hidden="true" className="size-icon-xs" />
										</Button>
									) : null}
								</div>
							))}
						</div>
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="objective-restrictions">{t("objective.dialog.restrictionsLabel")}</Label>
						<Input
							id="objective-restrictions"
							onChange={(event) => setRestrictions(event.target.value)}
							placeholder={t("objective.dialog.restrictionsPlaceholder")}
							value={restrictions}
						/>
					</div>

					{objective ? (
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="objective-rationale">{t("objective.dialog.rationaleLabel")}</Label>
							<Input
								id="objective-rationale"
								onChange={(event) => setRationale(event.target.value)}
								placeholder={t("objective.dialog.rationalePlaceholder")}
								value={rationale}
							/>
						</div>
					) : null}

					<DialogFooter>
						<Button onClick={() => onOpenChange(false)} type="button" variant="secondary">
							{t("objective.dialog.cancel")}
						</Button>
						<Button disabled={!canSubmit} loading={saving} type="submit" variant="primary">
							{objective ? t("objective.dialog.saveRevision") : t("objective.dialog.save")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

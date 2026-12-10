import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useOnboardingStep } from "../lib/onboarding-telemetry";
import { useShell } from "../lib/shell-context";
import { CreateProjectFlow } from "./CreateProjectFlow";
import { RutoIllustration } from "./illustrations/RutoIllustration";
import { WelcomePanel } from "./WelcomePanel";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";

// Board empty states: first-launch welcome (`BoardWelcome`) and project board
// with no worker sessions yet (`ProjectBoardEmpty`).
export function BoardWelcome() {
	const { cloneProject, createProject, initializeProjectRepository } = useShell();
	const requestNewTask = useUiStore((state) => state.requestNewTask);
	const completeWelcome = useOnboardingStep("welcome", true);
	// Adding the first project ends the welcome screen, which unmounts this
	// component, so completion is reported from the handlers rather than an effect.
	const done = <A extends unknown[]>(fn: (...args: A) => Promise<void>) => async (...args: A) => {
		await fn(...args);
		completeWelcome();
	};
	return (
		<WelcomePanel>
			<div
				className="flex h-full min-h-0 items-center justify-center overflow-y-auto px-6 py-8"
				data-testid="board-welcome"
				data-telemetry-zone="board.empty"
			>
				<div className="flex w-full max-w-preview-content flex-col items-center gap-4">
					<CreateProjectFlow
						embedded
						mode="choose"
						onCloneProject={done(cloneProject)}
						onCreateProject={done(createProject)}
						onInitializeProject={done(initializeProjectRepository)}
						onCreateStandaloneAgent={() => {
							completeWelcome();
							requestNewTask(STANDALONE_WORKSPACE_ID);
						}}
					/>
				</div>
			</div>
		</WelcomePanel>
	);
}

// The center owns the prominent actions while the header keeps quiet copies.
export function ProjectBoardEmpty({ actions, offer, illustration = true }: { actions: ReactNode; offer?: ReactNode; illustration?: boolean }) {
	const { t } = useTranslation();
	return (
		<div className="flex h-full min-h-0 items-center justify-center overflow-y-auto" data-testid="project-board-empty" data-telemetry-zone="board.empty">
			<div className="flex w-full max-w-xl flex-col items-center px-4 pb-empty-offset-y text-center">
				<div className="flex w-full max-w-preview-content flex-col items-center">
					{illustration ? <RutoIllustration className="mb-2" scene="board" /> : null}
					<h2 className="text-subtitle font-semibold tracking-tight text-foreground">{t("board.empty.title")}</h2>
					<p className="mt-2 text-control leading-relaxed text-muted-foreground">{t("board.empty.body")}</p>
					{actions}
				</div>
				{offer}
			</div>
		</div>
	);
}

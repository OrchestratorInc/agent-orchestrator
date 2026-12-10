import { useTranslation } from "react-i18next";
import { Laptop } from "@/components/app-icons";
import { useCanMoveSessionHere } from "../../hooks/useCanMoveSessionHere";
import { isMacPlatform } from "../../lib/platform";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import { useFreeCloudUsedSession } from "../FreeCloud";
import { noDragStyle } from "../PageTopbar";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/**
 * Whether a Cloud session can move back to this computer from a one-click
 * control, and the click itself. A move stops the agent, pushes the branch and
 * deletes the Cloud copy, so the click only opens the session menu's Move to
 * this computer, which says what moves before anything does. Not offered
 * while the free-hour card already offers the same move.
 */
export function useContinueHere(session: WorkspaceSession): { available: boolean; busy: boolean; start: () => void } {
	const movable = useCanMoveSessionHere(session);
	// The free-hour card already offers the same move; one offer at a time.
	const freeCloudCardShown = useFreeCloudUsedSession(session) !== undefined;
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const busy = useUiStore((state) => state.moveSessionTarget?.id === session.id);
	return { available: movable && !freeCloudCardShown, busy, start: () => openMoveSession(session) };
}

/**
 * "Continue on this computer" in a Cloud session's top bar: the way back from
 * Continue in cloud, in the same slot and one click away (see
 * {@link useContinueHere}).
 */
export function ContinueHereButton({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const { available, busy, start } = useContinueHere(session);
	if (!available) return null;

	const mac = isMacPlatform();
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span className="inline-flex" style={noDragStyle}>
					<Button
						type="button"
						size="sm"
						variant="quiet"
						data-priority="secondary"
						data-testid="continue-here"
						disabled={busy}
						onClick={start}
					>
						<Laptop className="size-icon-sm" aria-hidden="true" />
						<span data-compact-label>{mac ? t("cloudSuggest.continueHere.mac") : t("cloudSuggest.continueHere.other")}</span>
					</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent side="bottom">{mac ? t("cloudSuggest.continueHereTooltip.mac") : t("cloudSuggest.continueHereTooltip.other")}</TooltipContent>
		</Tooltip>
	);
}

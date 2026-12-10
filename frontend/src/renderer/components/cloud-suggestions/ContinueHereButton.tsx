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
 * "Continue on this computer" in a Cloud session's top bar: the way back from
 * Continue in cloud, in the same slot and one click away. A move stops the
 * agent, pushes the branch and deletes the Cloud copy, so the button only
 * opens the session menu's Move to this computer, which says what moves
 * before anything does. Shown while the session can move here.
 */
export function ContinueHereButton({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const movable = useCanMoveSessionHere(session);
	// The free-hour card already offers the same move; one offer at a time.
	const freeCloudCardShown = useFreeCloudUsedSession(session) !== undefined;
	const openMoveSession = useUiStore((state) => state.openMoveSession);
	const moving = useUiStore((state) => state.moveSessionTarget?.id === session.id);
	if (!movable || freeCloudCardShown) return null;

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
						disabled={moving}
						onClick={() => openMoveSession(session)}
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

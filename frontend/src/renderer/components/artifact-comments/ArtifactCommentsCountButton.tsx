import { MessageSquare } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

export function ArtifactCommentsCountButton({ count, countTestId, label, onToggle, pressed, tooltip }: {
	count: number;
	countTestId: string;
	label: string;
	onToggle: () => void;
	pressed: boolean;
	tooltip: string;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={label}
					aria-pressed={pressed}
					className={cn("relative", pressed && "bg-(--color-accent-weak) text-foreground")}
					onClick={onToggle}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					<MessageSquare aria-hidden="true" className="size-icon-sm" />
					{count > 0 ? (
						<span
							aria-hidden="true"
							className="pointer-events-none absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full bg-logo-accent px-1 text-center text-micro leading-3.5 font-medium text-logo-accent-foreground tabular-nums"
							data-testid={countTestId}
						>
							{count}
						</span>
					) : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{tooltip}</TooltipContent>
		</Tooltip>
	);
}

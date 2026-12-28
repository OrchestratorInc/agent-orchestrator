import { cn } from "@/lib/utils";
import { Skeleton } from "./ui/skeleton";

export function QuickRowSkeleton({ className }: { className?: string }) {
	return (
		<div aria-hidden="true" className={cn("flex h-7 items-center gap-2 px-2", className)} data-testid="quick-details-row-skeleton">
			<Skeleton className="size-icon-sm shrink-0 rounded-sm motion-reduce:animate-none" />
			<Skeleton className="h-3 w-28 motion-reduce:animate-none" />
			<Skeleton className="ml-auto h-3 w-10 motion-reduce:animate-none" />
		</div>
	);
}

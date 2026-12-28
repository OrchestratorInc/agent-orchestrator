import { cn } from "@/lib/utils";
import { Skeleton } from "./ui/skeleton";

export function QuickRowSkeleton({ className }: { className?: string }) {
	return (
		<div aria-hidden="true" className={cn("px-2 py-1.5 text-sm", className)} data-testid="quick-details-row-skeleton">
			<div className="flex h-[1lh] items-center gap-2">
				<Skeleton className="size-icon-sm shrink-0 rounded-sm motion-reduce:animate-none" />
				<Skeleton className="h-3 w-28 motion-reduce:animate-none" />
				<Skeleton className="ml-auto h-3 w-10 motion-reduce:animate-none" />
			</div>
		</div>
	);
}

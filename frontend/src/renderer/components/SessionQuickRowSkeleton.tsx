import { Skeleton } from "./ui/skeleton";

export function QuickRowSkeleton() {
	return (
		<div aria-hidden="true" className="px-2 py-1.5" data-quick-details-static-row="" data-testid="quick-details-row-skeleton">
			<div className="flex h-5 items-center gap-2">
				<Skeleton className="size-3.5 shrink-0" />
				<Skeleton className="h-3 w-28" />
				<Skeleton className="ml-auto h-3 w-10" />
			</div>
		</div>
	);
}

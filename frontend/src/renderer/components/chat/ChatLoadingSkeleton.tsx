import { Skeleton } from "../ui/skeleton";

/**
 * A chat while its history loads: the composer's own surface where the composer
 * lands and the last turn's bubbles above it, so nothing moves when the chat
 * arrives. It shows at once and holds still (styles.css stops the pulse).
 */
export function ChatLoadingSkeleton({ label }: { label: string }) {
	return (
		<div role="status" aria-busy="true" data-chat-loading="" className="flex h-full min-h-0 flex-col">
			<span className="sr-only">{label}</span>
			<div aria-hidden="true" className="flex min-h-0 flex-1 flex-col justify-end overflow-hidden px-4 pt-5 pb-5">
				<div className="mx-auto flex w-full max-w-3xl flex-col gap-4.5">
					<Skeleton className="h-14 w-120 max-w-full rounded-(--radius-chat-bubble)" />
					<Skeleton className="ms-auto h-14 w-96 max-w-full rounded-(--radius-chat-bubble)" />
					<Skeleton className="h-14 w-140 max-w-full rounded-(--radius-chat-bubble)" />
				</div>
			</div>
			<div aria-hidden="true" className="shrink-0 px-4 pb-3">
				<div className="mx-auto w-full max-w-3xl">
					<div className="cursor-chat-composer flex flex-col gap-2 p-3">
						<div className="min-h-14" />
						<div className="h-7" />
					</div>
				</div>
			</div>
		</div>
	);
}

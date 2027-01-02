import type { ComponentPropsWithRef } from "react";
import { cn } from "../../lib/utils";

const SPOKES = [0, 1, 2, 3, 4, 5, 6, 7] as const;

export function Spinner({ className, ...props }: ComponentPropsWithRef<"span">) {
	return (
		<span aria-hidden="true" className={cn("session-spinner", className)} {...props}>
			{SPOKES.map((spoke) => <span key={spoke} />)}
		</span>
	);
}

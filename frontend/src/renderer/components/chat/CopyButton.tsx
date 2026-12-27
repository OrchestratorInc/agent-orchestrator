/**
 * Copy to clipboard, with the only feedback that matters: whether it worked.
 *
 * A denied clipboard says nothing rather than claiming "Copied" — a false
 * confirmation costs the user the text they thought they had. Shared by the code
 * block and the message action row so both confirm the same way.
 */

import { cn } from "../../lib/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "@/components/app-icons";
import { aoBridge } from "../../lib/bridge";
import { Button, type ButtonProps } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

/** Long enough to be noticed, short enough that a second copy reads as a second copy. */
const CONFIRM_MS = 1400;

export function useCopyFeedback(key = "") {
	const [copiedKey, setCopiedKey] = useState<string>();
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

	useEffect(() => () => clearTimeout(timer.current), []);

	const confirm = useCallback(() => {
		setCopiedKey(key);
		clearTimeout(timer.current);
		timer.current = setTimeout(() => setCopiedKey(undefined), CONFIRM_MS);
	}, [key]);

	return { copied: copiedKey === key, confirm, reset: () => setCopiedKey(undefined) };
}

interface CopyActionProps {
	label: string;
	/** Icon-only, for places where a word of chrome would be one too many. */
	compact?: boolean;
	/** Overrides the default size (28px icon when compact, 28px text otherwise). */
	size?: ButtonProps["size"];
	className?: string;
	copiedLabel?: string;
	copyLabel?: string;
	loading?: boolean;
	loadingLabel?: string;
}

export function CopyButton({ text, ...props }: CopyActionProps & { text: string | (() => string) }) {
	const { copied, confirm } = useCopyFeedback();
	const copy = () => {
		void aoBridge.clipboard.writeText(typeof text === "function" ? text() : text).then(confirm, () => undefined);
	};
	return <CopyAction {...props} copied={copied} copy={copy} />;
}

export function CopyAction({
	label, compact, size, className, copiedLabel = "Copied", copied, copy, copyLabel = "Copy", loading, loadingLabel,
}: CopyActionProps & { copied: boolean; copy: () => void }) {
	const button = (
		<Button
			type="button"
			variant="quiet"
			size={size ?? (compact ? "icon-sm" : "sm")}
			onClick={copy}
			loading={loading}
			loadingLabel={loadingLabel}
			aria-label={copied ? copiedLabel : label}
			className={className}
		>
			{copied ? (
				<Check aria-hidden="true" className={cn(compact ? "size-icon-sm" : "size-icon-xs", "text-success")} />
			) : (
				<Copy aria-hidden="true" className={compact ? "size-icon-sm" : "size-icon-xs"} />
			)}
			{compact ? null : copied ? copiedLabel : copyLabel}
		</Button>
	);

	// Icon-only leaves nothing on screen to explain itself, so the tooltip
	// carries the label there and only there.
	if (!compact) return button;

	return (
		<Tooltip>
			<TooltipTrigger asChild>{button}</TooltipTrigger>
			<TooltipContent side="bottom">{copied ? copiedLabel : label}</TooltipContent>
		</Tooltip>
	);
}

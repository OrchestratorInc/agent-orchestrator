import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy, MoreHorizontal } from "@/components/app-icons";
import { aoBridge } from "../../lib/bridge";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";

function copyBubble(text: string | (() => string)) {
	void aoBridge.clipboard.writeText(typeof text === "function" ? text() : text).catch(() => undefined);
}

export function BubbleMoreMenu({ text, children }: { text: string; children: ReactElement }) {
	const { t } = useTranslation();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="quiet" size="icon-sm" aria-label={t("chat.bubbleMenu.more")}>
					<MoreHorizontal aria-hidden="true" className="size-icon-md" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuLabel>{children}</DropdownMenuLabel>
				<DropdownMenuItem onSelect={() => copyBubble(text)}>
					<Copy aria-hidden="true" />
					{t("chat.bubbleMenu.copy")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * Right-clicking a bubble in a chat drawn as bubbles opens the message's own
 * menu, even on its text, rather than the annotation box. Copy takes the whole
 * message as it was written.
 */
export function BubbleCopyMenu({ text, children }: { text: string | (() => string); children: ReactElement }) {
	const { t } = useTranslation();
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
			<ContextMenuContent>
				<ContextMenuItem onSelect={() => copyBubble(text)}>
					<Copy aria-hidden="true" />
					{t("chat.bubbleMenu.copy")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

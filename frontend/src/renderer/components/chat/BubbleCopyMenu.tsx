import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Copy } from "@/components/app-icons";
import { aoBridge } from "../../lib/bridge";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "../ui/context-menu";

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
				<ContextMenuItem onSelect={() => void aoBridge.clipboard.writeText(typeof text === "function" ? text() : text).catch(() => undefined)}>
					<Copy aria-hidden="true" />
					{t("chat.bubbleMenu.copy")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

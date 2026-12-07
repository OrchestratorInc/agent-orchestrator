import { useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { backOr } from "../lib/backNavigation";
import { ComposerEditor } from "../lib/chat/ComposerEditor";
import { readChatSheet, releaseChatSheet } from "../lib/chat/chatSheetRegistry";
import { useSheetEntryPresent } from "../lib/chat/useSheetEntryPresent";

/**
 * A long draft at full screen, opened from the composer's expand control. It
 * edits the composer's own draft, so leaving it any way keeps what was typed.
 */
export default function ComposerEditorRoute() {
	const router = useRouter();
	const { sheetKey } = useLocalSearchParams<{ sheetKey?: string }>();
	const entry = readChatSheet(sheetKey);
	const editor = entry?.kind === "composer-editor" ? entry : undefined;
	const cursor = useRef(editor?.initialText.length ?? 0);
	// However the editor leaves (collapse, back, send), the composer learns once,
	// with the caret where it was left.
	useEffect(() => () => {
		editor?.onClosed(cursor.current);
		releaseChatSheet(sheetKey);
	}, [editor, sheetKey]);
	// Go back rather than draw an empty page when the hand-off is gone.
	useSheetEntryPresent(Boolean(editor));
	if (!editor) return null;
	return <ComposerEditor
		initialText={editor.initialText}
		placeholder={editor.placeholder}
		sendLabel={editor.sendLabel}
		canSendEmpty={editor.canSendEmpty}
		onChange={editor.onChange}
		onCursor={(value) => { cursor.current = value; }}
		onCollapse={() => backOr(router)}
		onSend={() => { backOr(router); editor.onSend(); }}
	/>;
}

export { RouteErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";

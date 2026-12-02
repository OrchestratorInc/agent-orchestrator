import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export type ChatScrollModule = {
	/**
	 * Moves the scroll view (or the one inside the view) for a chat that follows
	 * its newest message: holds what it shows still through layout changes and
	 * follows output, gliding or, without `glides` (Reduce Motion), going
	 * straight to the end (see ChatFollow). Or stops. Resolves whether native
	 * code now follows (false when it could not take the list).
	 */
	setFollowing(viewTag: number, following: boolean, glides: boolean): Promise<boolean>;
	/** Brings a list native code follows to its end now, whatever moved it away; false when it does not follow it. */
	catchUp(viewTag: number): Promise<boolean>;
};

// Android only. A build that predates the module (an OTA onto an old binary)
// has none: the list then follows from JS alone.
export const ChatScroll = Platform.OS === "android" ? requireOptionalNativeModule<ChatScrollModule>("AOChatScroll") : null;

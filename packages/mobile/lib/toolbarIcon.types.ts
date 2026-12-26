import type { AndroidSymbol } from "expo-symbols";
import type { ImageSourcePropType } from "react-native";
import type { SFSymbol } from "sf-symbols-typescript";
import type { AppSymbolName, IOSSymbol, symbols } from "./symbols";

/**
 * Material Symbols bundled as vector drawables in assets/icons, by their Android
 * name: the app's one drawable registry. Android's native header items, Compose
 * `Icon` and MenuView actions take an image source rather than a glyph name, so
 * a symbol is only available to them once its drawable is, and every Android
 * surface takes it from `materialDrawable` in ./toolbarIcon.android. Add one with
 * `node packages/mobile/scripts/generate-material-drawables.mjs <name>`, list it
 * here and require it in ./toolbarIcon.android.
 */
export const materialDrawableNames = [
	"account_circle",
	"add",
	"add_comment",
	"archive",
	"arrow_back_ios_new",
	"arrow_downward",
	"arrow_drop_down",
	"arrow_forward",
	"arrow_upward",
	"attach_file",
	"bolt",
	"bug_report",
	"build",
	"cameraswitch",
	"chat_bubble",
	"check",
	"check_circle",
	"chevron_right",
	"close",
	"cloud",
	"code",
	"compress",
	"content_copy",
	"contrast",
	"create_new_folder",
	"data_usage",
	"delete",
	"description",
	"desktop_windows",
	"developer_board",
	"devices",
	"difference",
	"dns",
	"draft",
	"edit",
	"expand_less",
	"expand_more",
	"filter_list",
	"find_in_page",
	"flash_auto",
	"flash_off",
	"flash_on",
	"folder",
	"group",
	"history",
	"host",
	"keep",
	"keep_off",
	"language",
	"laptop",
	"lightbulb",
	"logout",
	"mark_email_read",
	"mark_email_unread",
	"mic",
	"more_horiz",
	"more_vert",
	"network_check",
	"notifications",
	"open_in_new",
	"palette",
	"person_add",
	"photo",
	"photo_camera",
	"play_arrow",
	"power_settings_new",
	"qr_code_scanner",
	"rate_review",
	"refresh",
	"science",
	"search",
	"send",
	"sensors",
	"settings",
	"share",
	"smartphone",
	"speed",
	"stacks",
	"stop",
	"system_update",
	"tab",
	"terminal",
	"tune",
	"unfold_more",
	"verified_user",
	"vertical_align_top",
	"visibility",
	"visibility_off",
	"wrap_text",
] as const satisfies readonly AndroidSymbol[];

export type MaterialDrawableName = (typeof materialDrawableNames)[number];

/** Registry glyphs whose Android drawable is bundled, so they work as native header items on both platforms. */
export type ToolbarSymbolName = {
	[Name in AppSymbolName]: (typeof symbols)[Name]["android"] extends MaterialDrawableName ? Name : never;
}[AppSymbolName];

/** A registry name, or a one-off pair whose Android side has a bundled drawable. */
export type ToolbarSymbol = ToolbarSymbolName | { ios: IOSSymbol; android: MaterialDrawableName };

/** What the `icon` prop of `Stack.Toolbar.Button` and `Stack.Toolbar.Menu` takes. */
export type ToolbarIcon = SFSymbol | ImageSourcePropType;

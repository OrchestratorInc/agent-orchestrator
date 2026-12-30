import { Platform, type StyleProp, type ViewStyle } from "react-native";
import type { WorkerSearch } from "./worker-search-bar";
import { space } from "./tokens";

/**
 * The field's height: iOS's glass capsule, as the system's own search field;
 * Android's Material 3 text field at its standard height.
 */
export const WORKER_SEARCH_FIELD_HEIGHT = Platform.OS === "android" ? 56 : 44;

/** The open search bar's height: the field and its padding above and below. */
export const WORKER_SEARCH_BAR_HEIGHT = WORKER_SEARCH_FIELD_HEIGHT + space.sm * 2;

/** What the search hook asks of whichever field is open. */
export type SearchFieldHandle = { focus(): unknown; blur(): unknown };

export type OpenSearchFieldProps = { search: WorkerSearch; style?: StyleProp<ViewStyle> };

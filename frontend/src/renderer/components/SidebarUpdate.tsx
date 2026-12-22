
import { cn } from "../lib/utils";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS } from "./NavRowHighlight";

/** Collapsed footer icon-rail control: same growing highlight in the square. */
export const FOOTER_RAIL_BUTTON_CLASS = cn(
	NAV_ROW_HIGHLIGHT_HOST_CLASS,
	"grid size-control-board place-items-center rounded-lg text-muted-foreground [&_svg]:size-icon-md",
);

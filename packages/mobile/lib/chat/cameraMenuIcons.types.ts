import type { MenuAction } from "@expo/ui/community/menu";

/** The leading glyph of each row in the camera panel's "⋯" menu. */
export type CameraMenuIcons = Record<"flip" | "flashOff" | "flashAuto" | "flashOn", MenuAction["image"]>;

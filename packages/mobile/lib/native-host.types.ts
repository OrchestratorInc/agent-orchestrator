import type { UniversalHostProps } from "@expo/ui";

export type InlineHostProps = Omit<UniversalHostProps, "ignoreSafeArea">;
export type ScreenHostProps = UniversalHostProps;

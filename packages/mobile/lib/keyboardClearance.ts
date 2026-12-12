import type { ModifierConfig } from "@expo/ui/swift-ui/modifiers";

/**
 * Room kept between a focused field and the keyboard on iOS: a row's height,
 * so the field's whole row and the start of its footer show above the keys.
 */
export const FORM_KEYBOARD_CLEARANCE = 44;

/**
 * For a SwiftUI Form (or FieldGroup) with text fields. UIKit scrolls only the
 * focused text field itself into view, flush with the keys, so a field near the
 * bottom of a form stood half under the keyboard with its footer hidden. While
 * the keyboard is up this insets the form's content by `height` more, and the
 * field lands that far above it; with the keyboard down it changes nothing.
 * A native modifier added to @expo/ui in patches/@expo+ui+57.0.26.patch; the
 * config is the one @expo/ui's createModifier builds.
 */
export function keyboardClearance(height = FORM_KEYBOARD_CLEARANCE): ModifierConfig {
	return { $type: "keyboardClearance", height };
}

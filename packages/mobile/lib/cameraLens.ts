// Picks which rear lens the QR scanner should use on iOS. Pure, so it can be
// unit-tested without a camera — mirroring `pushStatus.ts`.
//
// Since expo-camera 58, getAvailableLensesAsync() reports each lens as a
// `LensInfo` and `selectedLens` is matched natively against
// AVCaptureDevice.DeviceType's raw value (see CameraSessionManager.updateDevice:
// `$0.deviceType.rawValue == delegate.selectedLens`), not its localized name.
// The device type is stable across locales, so no name matching is needed.
//
// The native default is the problem this solves: iOS hands back a *virtual*
// device ("Back Dual Wide Camera" / "Back Triple Camera") whose widest member
// is the 0.5x ultra-wide, so the preview opens zoomed out. Ultra-wide is the
// worst lens for scanning — the code covers fewer pixels, so it must be held
// much closer, and the ultra-wide's longer minimum focus distance makes
// close-ups soft.

/** AVCaptureDevice.DeviceType.builtInWideAngleCamera: the plain 1x lens. */
export const NORMAL_LENS = "AVCaptureDeviceTypeBuiltInWideAngleCamera";

/** The parts of expo-camera's `LensInfo` this needs. */
export type Lens = { deviceType: string; localizedName: string };

/**
 * Chooses the normal (1x) lens from the lenses the camera reports, or
 * undefined to keep whatever the native default is.
 *
 * Returning undefined rather than guessing matters: `selectedLens` that matches
 * no device leaves the session on the native default, so a lens is only named
 * when the camera reported it.
 */
export function pickNormalLens(lenses: readonly Lens[]): string | undefined {
	return lenses.find((lens) => lens.deviceType === NORMAL_LENS)?.deviceType;
}

// gifenc 1.0.3 ships no type declarations; this covers the part the browser
// recorder uses (src/main/browser-host/recording-gif.ts).
declare module "gifenc" {
	export type Palette = number[][];
	export type PaletteFormat = "rgb565" | "rgb444" | "rgba4444";

	export function quantize(
		rgba: Uint8Array | Uint8ClampedArray,
		maxColors: number,
		options?: { format?: PaletteFormat; oneBitAlpha?: boolean | number; clearAlpha?: boolean },
	): Palette;

	export function applyPalette(
		rgba: Uint8Array | Uint8ClampedArray,
		palette: Palette,
		format?: PaletteFormat,
	): Uint8Array;

	export type FrameOptions = {
		palette?: Palette;
		delay?: number;
		repeat?: number;
		transparent?: boolean;
		transparentIndex?: number;
		first?: boolean;
		dispose?: number;
	};

	export type Encoder = {
		writeFrame(index: Uint8Array, width: number, height: number, options?: FrameOptions): void;
		finish(): void;
		bytes(): Uint8Array;
		bytesView(): Uint8Array;
		reset(): void;
	};

	export function GIFEncoder(options?: { auto?: boolean; initialCapacity?: number }): Encoder;
}

import type { ComponentType, SVGProps } from "react";

export type AppIcon = ComponentType<SVGProps<SVGSVGElement>>;

export function BrowserIcon({ strokeWidth, ...props }: SVGProps<SVGSVGElement>) {
	// Editorial globe on the shared 17x17 cropped 20x20 / 1.35 stroke system (see ICONS.md).
	return (
		<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="1.5 1.5 17 17" fill="none" stroke="currentColor" strokeWidth={strokeWidth !== undefined ? Number(strokeWidth) * (1.35 / 1.5) : 1.35} strokeLinecap="round" strokeLinejoin="round" {...props}>
			<circle cx="10" cy="10" r="6.8" />
			<ellipse cx="10" cy="10" rx="3.1" ry="6.8" />
			<path d="M3.55 7.75H16.45" />
			<path d="M3.55 12.25H16.45" />
		</svg>
	);
}

// Codex mark: a rounded terminal tile holding a `<` prompt and a caret bar,
// drawn monochrome in lucide's 24x24 stroke style so it inherits color/size
// from the slot it sits in (unlike the full-color brand logo, which carries a
// white background chip and a gradient that won't theme against our surfaces).
export function CodexIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="24"
			height="24"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="2"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			{...props}
		>
			<rect x="3" y="3" width="18" height="18" rx="5" />
			<path d="M10.5 9.5 8 12l2.5 2.5" />
			<path d="M13.5 14.5H16" />
		</svg>
	);
}

// Orchestrator mark: a parent node curving smoothly into three child nodes,
// drawn on the shared 20x20 / 1.55 editorial stroke system (see ICONS.md).
export function OrchestratorIcon({ className, strokeWidth, ...props }: SVGProps<SVGSVGElement>) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="20"
			height="20"
			viewBox="1.5 1.5 17 17"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth !== undefined ? Number(strokeWidth) * (1.35 / 2) : 1.35}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			{...props}
		>
			<circle cx="10" cy="4.2" r="1.75" />
			<circle cx="3.85" cy="15.8" r="1.45" />
			<circle cx="10" cy="15.8" r="1.45" />
			<circle cx="16.15" cy="15.8" r="1.45" />
			<path d="M10 6.0V14.3" />
			<path d="M10 8.8C10 10.65 3.85 9.85 3.85 12.25V14.3" />
			<path d="M10 8.8C10 10.65 16.15 9.85 16.15 12.25V14.3" />
		</svg>
	);
}

// Subagents mark: IconOven's "Agent robot" (https://iconoven.com/icons/agent-robot),
// a 24x24 stroke glyph that drops into the same slots as the lucide icons. The eyes
// are drawn at 4/3 of the stroke, as in the original.
//
// MIT License. Copyright (c) 2026 Appic Marketing LLC (IconOven)
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the "Software"), to deal in the
// Software without restriction, including without limitation the rights to use,
// copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
// Software, and to permit persons to whom the Software is furnished to do so,
// subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
// FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
// COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN
// AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
// WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
export function SubagentIcon({ className, strokeWidth, ...props }: SVGProps<SVGSVGElement>) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="20"
			height="20"
			viewBox="1.5 1.5 17 17"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth !== undefined ? Number(strokeWidth) * (1.35 / 1.5) : 1.35}
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			{...props}
		>
			<path d="M10 2.55Q10.2 3.95 11.55 4.15Q10.2 4.35 10 5.75Q9.8 4.35 8.45 4.15Q9.8 3.95 10 2.55Z" />
			<rect x="3.2" y="7.4" width="13.6" height="10.0" rx="3.6" />
			<rect x="6.0" y="10.3" width="8.0" height="3.8" rx="1.9" />
			<path d="M8.3 12.2H8.31" strokeWidth="2.0" />
			<path d="M11.7 12.2H11.71" strokeWidth="2.0" />
		</svg>
	);
}

// VS Code's ribbon mark, drawn as a filled 24x24 glyph so it sits in the same
// slots as the lucide icons. Filled (not stroked) because the mark reads as a
// solid shape at topbar size; `currentColor` lets the topbar variant tint it.
export function VSCodeIcon({ className, ...props }: SVGProps<SVGSVGElement>) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="24"
			height="24"
			viewBox="0 0 24 24"
			fill="currentColor"
			className={className}
			{...props}
		>
			<path d="M23.15 2.587 18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z" />
		</svg>
	);
}

// Editor brand marks, drawn as filled 24x24 glyphs alongside VSCodeIcon so the
// "Open with" list shows each editor's own logo rather than a stand-in. Paths
// are simple-icons' (cursor, windsurf, zedindustries); VS Code is hand-authored
// because simple-icons does not carry that restricted brand.
function BrandGlyph({
	d,
	className,
	viewBox = "0 0 24 24",
	...props
}: SVGProps<SVGSVGElement> & { d: string; viewBox?: string }) {
	return (
		<svg
			xmlns="http://www.w3.org/2000/svg"
			width="24"
			height="24"
			viewBox={viewBox}
			fill="currentColor"
			className={className}
			{...props}
		>
			<path d={d} />
		</svg>
	);
}

const CURSOR_PATH =
	"M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23";

const WINDSURF_PATH =
	"M23.55 5.067c-1.2038-.002-2.1806.973-2.1806 2.1765v4.8676c0 .972-.8035 1.7594-1.7597 1.7594-.568 0-1.1352-.286-1.4718-.7659l-4.9713-7.1003c-.4125-.5896-1.0837-.941-1.8103-.941-1.1334 0-2.1533.9635-2.1533 2.153v4.8957c0 .972-.7969 1.7594-1.7596 1.7594-.57 0-1.1363-.286-1.4728-.7658L.4076 5.1598C.2822 4.9798 0 5.0688 0 5.2882v4.2452c0 .2147.0656.4228.1884.599l5.4748 7.8183c.3234.462.8006.8052 1.3509.9298 1.3771.313 2.6446-.747 2.6446-2.0977v-4.893c0-.972.7875-1.7593 1.7596-1.7593h.003a1.798 1.798 0 0 1 1.4718.7658l4.9723 7.0994c.4135.5905 1.05.941 1.8093.941 1.1587 0 2.1515-.9645 2.1515-2.153v-4.8948c0-.972.7875-1.7594 1.7596-1.7594h.194a.22.22 0 0 0 .2204-.2202v-4.622a.22.22 0 0 0-.2203-.2203Z";

const ZED_PATH =
	"M2.25 1.5a.75.75 0 0 0-.75.75v16.5H0V2.25A2.25 2.25 0 0 1 2.25 0h20.095c1.002 0 1.504 1.212.795 1.92L10.764 14.298h3.486V12.75h1.5v1.922a1.125 1.125 0 0 1-1.125 1.125H9.264l-2.578 2.578h11.689V9h1.5v9.375a1.5 1.5 0 0 1-1.5 1.5H5.185L2.562 22.5H21.75a.75.75 0 0 0 .75-.75V5.25H24v16.5A2.25 2.25 0 0 1 21.75 24H1.655C.653 24 .151 22.788.86 22.08L13.19 9.75H9.75v1.5h-1.5V9.375A1.125 1.125 0 0 1 9.375 8.25h5.314l2.625-2.625H5.625V15h-1.5V5.625a1.5 1.5 0 0 1 1.5-1.5h13.19L21.438 1.5z";

export function CursorIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={CURSOR_PATH} {...props} />;
}

export function WindsurfIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={WINDSURF_PATH} {...props} />;
}

export function ZedIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={ZED_PATH} {...props} />;
}

const SUBLIME_PATH =
	"M20.953.004a.397.397 0 0 0-.18.017L3.225 5.585c-.175.055-.323.214-.402.398a.42.42 0 0 0-.06.22v5.726a.42.42 0 0 0 .06.22c.079.183.227.341.402.397l7.454 2.364-7.454 2.363c-.255.08-.463.374-.463.655v5.688c0 .282.208.444.463.363l17.55-5.565c.237-.075.426-.336.452-.6.003-.022.013-.04.013-.065V12.06c0-.281-.208-.575-.463-.656L13.4 9.065l7.375-2.339c.255-.08.462-.375.462-.656V.384c0-.211-.117-.355-.283-.38z";

const JETBRAINS_PATH =
	"M2.345 23.997A2.347 2.347 0 0 1 0 21.652V10.988C0 9.665.535 8.37 1.473 7.433l5.965-5.961A5.01 5.01 0 0 1 10.989 0h10.666A2.347 2.347 0 0 1 24 2.345v10.664a5.056 5.056 0 0 1-1.473 3.554l-5.965 5.965A5.017 5.017 0 0 1 13.007 24v-.003H2.345Zm8.969-6.854H5.486v1.371h5.828v-1.371ZM3.963 6.514h13.523v13.519l4.257-4.257a3.936 3.936 0 0 0 1.146-2.767V2.345c0-.678-.552-1.234-1.234-1.234H10.989a3.897 3.897 0 0 0-2.767 1.145L3.963 6.514Zm-.192.192L2.256 8.22a3.944 3.944 0 0 0-1.145 2.768v10.664c0 .678.552 1.234 1.234 1.234h10.666a3.9 3.9 0 0 0 2.767-1.146l1.512-1.511H3.771V6.706Z";

const VSCODIUM_PATH =
	"M11.583.54a1.467 1.467 0 0 0-.441 2.032c2.426 3.758 2.999 6.592 2.75 9.075-1.004 4.756-3.187 5.721-5.094 5.721-1.863 0-1.364-3.065.036-3.962.836-.522 1.906-.861 2.728-.861.814 0 1.474-.658 1.474-1.47 0-.812-.66-1.47-1.474-1.47-.96 0-1.901.202-2.78.545.18-.847.246-1.762.014-2.735-.352-1.477-1.367-2.889-3.128-4.257a1.476 1.476 0 0 0-2.069.256c-.5.64-.384 1.564.259 2.063 1.435 1.114 1.908 1.939 2.07 2.618.162.679.032 1.407-.293 2.408-.416 1.349-.9 2.553-1.11 3.708-.105.568-.114 1.187-.14 1.68-1.034-1.006-1.438-2.336-1.438-4.279 0-.811-.66-1.47-1.474-1.47-.814.001-1.473.659-1.473 1.47 0 2.654.776 5.179 2.855 6.863 1.883 1.793 6.67 1.13 6.67 4.01 0 .812 1.19 1.208 2.004 1.208.834 0 1.885-.558 1.885-1.208 0-3.267 3.443-5.253 9.11-5.244A1.472 1.472 0 0 0 24 15.773 1.472 1.472 0 0 0 22.53 14.3c-.388 0-.765.013-1.138.035.634-1.49.915-3.13.857-4.903a1.473 1.473 0 0 0-1.522-1.42 1.472 1.472 0 0 0-1.425 1.517c.076 2.32-.01 4.393-1.74 5.485-.49.31-1.062.58-1.604.58.42-1.145.738-2.353.869-3.655.083-.83.091-1.818-.003-2.585-.148-1.188-.325-2.535.126-3.55.405-.874 1.313-1.24 2.645-1.24.814 0 1.473-.659 1.473-1.47 0-.811-.659-1.47-1.473-1.47-1.98 0-3.481 1.042-4.332 2.3-.445-.95-.987-1.929-1.642-2.943a1.474 1.474 0 0 0-2.037-.44z";

const ANDROID_STUDIO_PATH =
	"M19.2693 10.3368c-.3321 0-.6026.2705-.6026.6031v9.8324h-1.7379l-3.3355-6.9396c.476-.5387.6797-1.286.5243-2.0009a2.2862 2.2862 0 0 0-1.2893-1.6248v-.8124c.0121-.2871-.1426-.5787-.4043-.7407-.1391-.0825-.2884-.1234-.4402-.1234a.8478.8478 0 0 0-.4318.1182c-.2701.1671-.4248.4587-.4123.7662l-.0003.721c-1.0149.3668-1.6619 1.4153-1.4867 2.5197a2.282 2.282 0 0 0 .5916 1.2103l-3.2096 6.9064H4.0928c-1.0949-.007-1.9797-.8948-1.9832-1.9896V5.016c-.0055 1.1024.8836 2.0006 1.9859 2.0062a2.024 2.024 0 0 0 .1326-.0037h14.7453s2.5343-.2189 2.8619 1.5392c-.2491.0287-.4449.2321-.4449.4889 0 .7115-.5791 1.2901-1.3028 1.2901h-.8183zM17.222 22.5366c.2347.4837.0329 1.066-.4507 1.3007-.1296.0629-.2666.0895-.4018.0927a.9738.9738 0 0 1-.3194-.0455c-.024-.0078-.046-.0209-.0694-.0305a.9701.9701 0 0 1-.2277-.1321c-.0247-.0192-.0495-.038-.0724-.0598-.0825-.0783-.1574-.1672-.21-.2757l-1.2554-2.6143-1.5585-3.2452a.7725.7725 0 0 0-.6995-.4443h-.0024a.792.792 0 0 0-.7083.4443l-1.5109 3.2452-1.2321 2.6464a.9722.9722 0 0 1-.7985.5795c-.0626.0053-.1238-.0024-.185-.0087-.0344-.0036-.069-.0053-.1025-.0124-.0489-.0103-.0954-.0278-.142-.0452-.0301-.0113-.0613-.0197-.0901-.0339-.0496-.0244-.0948-.0565-.1397-.0889-.0217-.0156-.0457-.0275-.0662-.045a.9862.9862 0 0 1-.1695-.1844.9788.9788 0 0 1-.0708-.9852l.8469-1.8223 3.2676-7.0314a1.7964 1.7964 0 0 1-.7072-1.1637c-.1555-.9799.5129-1.9003 1.4928-2.0559V9.3946a.3542.3542 0 0 1 .1674-.3155.3468.3468 0 0 1 .3541 0 .354.354 0 0 1 .1674.3155v1.159l.0129.0064a1.8028 1.8028 0 0 1 1.2878 1.378 1.7835 1.7835 0 0 1-.6439 1.7836l3.3889 7.0507.8481 1.7643zM12.9841 12.306c.0042-.6081-.4854-1.1044-1.0935-1.1085a1.1204 1.1204 0 0 0-.7856.3219 1.101 1.101 0 0 0-.323.7716c-.0042.6081.4854 1.1044 1.0935 1.1085h.0077c.6046 0 1.0967-.488 1.1009-1.0935zm-1.027 5.2768c-.1119.0005-.2121.0632-.2571.1553l-1.4127 3.0342h3.3733l-1.4564-3.0328a.274.274 0 0 0-.2471-.1567zm8.1432-6.7459l-.0129-.0001h-.8177a.103.103 0 0 0-.103.103v12.9103a.103.103 0 0 0 .0966.103h.8435c.9861-.0035 1.7836-.804 1.7836-1.79V9.0468c0 .9887-.8014 1.7901-1.7901 1.7901zM2.6098 5.0161v.019c.0039.816.6719 1.483 1.4874 1.4869a12.061 12.061 0 0 1 .1309-.0034h1.1286c.1972-1.315.7607-2.525 1.638-3.4859H4.0993c-.9266.0031-1.6971.6401-1.9191 1.4975.2417.0355.4296.235.4296.4859zm6.3381-2.8977L7.9112.3284a.219.219 0 0 1 0-.2189A.2384.2384 0 0 1 8.098 0a.219.219 0 0 1 .1867.1094l1.0496 1.8158a6.4907 6.4907 0 0 1 5.3186 0L15.696.1094a.2189.2189 0 0 1 .3734.2189l-1.0302 1.79c1.6671.9125 2.7974 2.5439 3.0975 4.4018l-12.286-.0014c.3004-1.8572 1.4305-3.488 3.0972-4.4003zm5.3774 2.6202a.515.515 0 0 0 .5271.5028.515.515 0 0 0 .5151-.5151.5213.5213 0 0 0-.8885-.367.5151.5151 0 0 0-.1537.3793zm-5.7178-.0067a.5151.5151 0 0 0 .5207.5095.5086.5086 0 0 0 .367-.1481.5215.5215 0 1 0-.734-.7341.515.515 0 0 0-.1537.3727z";

export function SublimeIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={SUBLIME_PATH} {...props} />;
}

export function JetBrainsIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={JETBRAINS_PATH} {...props} />;
}

export function VSCodiumIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={VSCODIUM_PATH} {...props} />;
}

export function AndroidStudioIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={ANDROID_STUDIO_PATH} {...props} />;
}

// Simple Icons (CC0): the platform marks on the Device tab's iOS and Android choices.
const APPLE_PATH =
	"M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701";

const ANDROID_PATH =
	"M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0254-1.1191a1.1001 1.1001 0 0 0-.9844-.4785 1.1062 1.1062 0 0 0-.8984.4902zm-.0567 8.2754c.5493.0029.9945.4508.9942 1.0002-.0003.5493-.4449.9969-.9942 1.0002-.5523.0024-1.0019-.4458-1.0019-.998 0-.5523.4496-1.0004 1.002-.998zm-12.7695.0049c.5493-.0029.9961.4447.9961.9945 0 .5498-.4468.9974-.9961.9964-.5493.0033-.9947-.4422-.9942-.9963.0005-.5541.4449-.9938.9942-.9946z";

export function AppleIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={APPLE_PATH} {...props} />;
}

export function AndroidIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={ANDROID_PATH} {...props} />;
}

const ANTIGRAVITY_PATH =
	"M144.248 149.062c7.5 5.626 18.75 1.876 8.437-8.437-30.937-30-24.375-112.5-62.812-112.5-38.438 0-31.875 82.5-62.813 112.5-11.25 11.25.938 14.063 8.438 8.437 29.062-19.687 27.187-54.375 54.375-54.375 27.187 0 25.312 34.688 54.375 54.375Z";

export function AntigravityIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d={ANTIGRAVITY_PATH} viewBox="0 0 180 180" {...props} />;
}

// Compact Finder face, kept as SVG so it sizes exactly like the other menu icons.
export function FinderIcon(props: SVGProps<SVGSVGElement>) {
	return (
		<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" {...props}>
			{/* oxlint-disable-next-line shadcn/no-raw-colors -- Finder's own brand colours */}
			<rect x="2" y="2" width="20" height="20" rx="3" fill="#58B9F5" />
			{/* oxlint-disable-next-line shadcn/no-raw-colors -- Finder's own brand colours */}
			<path d="M13 2h6a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3h-6v-9h-3l3-11Z" fill="#DDEFFD" />
			{/* oxlint-disable-next-line shadcn/no-raw-colors -- Finder's own brand colours */}
			<path d="M7 7v3m10-3v3M6 15c3 3 9 3 12 0" stroke="#183D64" strokeWidth="1.5" strokeLinecap="round" />
		</svg>
	);
}

// Ghostty mark from Simple Icons (CC0). Always use this mark: macOS can return
// a generic application placeholder as a valid native icon for Ghostty.
export function GhosttyIcon(props: SVGProps<SVGSVGElement>) {
	return <BrandGlyph d="M12 0C6.7 0 2.4 4.3 2.4 9.6v11.146c0 1.772 1.45 3.267 3.222 3.254a3.18 3.18 0 0 0 1.955-.686 1.96 1.96 0 0 1 2.444 0 3.18 3.18 0 0 0 1.976.686c.75 0 1.436-.257 1.98-.686.715-.563 1.71-.587 2.419-.018.59.476 1.355.743 2.182.699 1.705-.094 3.022-1.537 3.022-3.244V9.601C21.6 4.3 17.302 0 12 0M6.069 6.562a1 1 0 0 1 .46.131l3.578 2.065v.002a.974.974 0 0 1 0 1.687L6.53 12.512a.975.975 0 0 1-.976-1.687L7.67 9.602 5.553 8.38a.975.975 0 0 1 .515-1.818m7.438 2.063h4.7a.975.975 0 1 1 0 1.95h-4.7a.975.975 0 0 1 0-1.95" {...props} />;
}

type Track = number[][];
type Apply = (seconds: number) => void;

const RIPPLE_SECONDS = 0.4;

function parseTrack(spec: string): Track {
	return spec.split(";").map((point) => point.split(",").map(Number));
}

function easeInOut(progress: number): number {
	return progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2;
}

function clamp(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function sample(track: Track, seconds: number): number[] {
	const next = track.findIndex(([at]) => seconds < at);
	if (next === 0) return track[0].slice(1);
	if (next < 0) return track[track.length - 1].slice(1);
	const from = track[next - 1];
	const to = track[next];
	const progress = easeInOut((seconds - from[0]) / (to[0] - from[0]));
	return to.slice(1).map((value, index) => from[index + 1] + (value - from[index + 1]) * progress);
}

function parseCue(spec: string): (seconds: number) => boolean {
	const ranges = spec.split(",").map((range) => range.split("-").map(Number));
	return (seconds) => ranges.some(([start, end]) => seconds >= start && seconds < end);
}

export function compileScene(root: HTMLElement, boardWidth: number): Apply {
	const applies: Apply[] = [];
	const each = (name: string, compile: (element: HTMLElement, spec: string) => Apply) => {
		for (const element of root.querySelectorAll<HTMLElement>(`[data-${name}]`)) applies.push(compile(element, element.getAttribute(`data-${name}`) ?? ""));
	};
	const bounds = root.getBoundingClientRect();
	const scale = bounds.width / boardWidth || 1;
	const anchors = new Map([...root.querySelectorAll<HTMLElement>("[data-anchor]")].map((element) => {
		const box = element.getBoundingClientRect();
		return [element.dataset.anchor, `${(box.left + box.width / 2 - bounds.left) / scale},${(box.top + box.height / 2 - bounds.top) / scale}`];
	}));
	const resolve = (spec: string) => spec.replace(/@([\w-]+)/g, (_, name: string) => anchors.get(name) ?? "0,0");

	each("cue", (element, spec) => {
		const active = parseCue(spec);
		return (seconds) => element.toggleAttribute("data-shown", active(seconds));
	});
	each("toggle", (element, spec) => {
		const active = parseCue(spec);
		return (seconds) => element.toggleAttribute("data-on", active(seconds));
	});
	each("path", (element, spec) => {
		const track = parseTrack(resolve(spec));
		const [shutFrom, shutTo] = (element.dataset.shut ?? "").split(",").map(Number);
		return (seconds) => {
			const [x, y, zoom = 1] = sample(track, seconds);
			const shut = shutTo ? ` rotateX(${-90 * easeInOut(clamp((seconds - shutFrom) / (shutTo - shutFrom)))}deg)` : "";
			element.style.transform = `translate(${x}px, ${y}px) scale(${zoom})${shut}`;
		};
	});
	each("ripple", (element, spec) => {
		const [at, x, y] = resolve(spec).split(",").map(Number);
		return (seconds) => {
			const progress = (seconds - at) / RIPPLE_SECONDS;
			element.style.opacity = progress > 0 && progress < 1 ? String(0.9 * (1 - progress)) : "0";
			element.style.transform = `translate(${x}px, ${y}px) scale(${0.35 + 0.75 * clamp(progress)})`;
		};
	});
	each("meter", (element, spec) => {
		const track = parseTrack(spec);
		return (seconds) => { element.style.transform = `scaleX(${sample(track, seconds)[0]})`; };
	});
	each("percent", (element, spec) => {
		const track = parseTrack(spec);
		const label = element.dataset.percentLabel ?? "%n";
		return (seconds) => { element.textContent = label.replace("%n", String(Math.round(sample(track, seconds)[0] * 100))); };
	});
	each("typed", (element, spec) => {
		const [start, end] = spec.split(",").map(Number);
		const characters = Array.from(element.dataset.text ?? "");
		return (seconds) => { element.textContent = characters.slice(0, Math.floor(clamp((seconds - start) / (end - start)) * characters.length)).join(""); };
	});
	return (seconds) => { for (const apply of applies) apply(seconds); };
}

export type Body = {
	x: number;
	y: number;
	vx: number;
	vy: number;
	angle: number;
	spin: number;
	/** How it is squeezed: `flat` is wide and short (below 0, tall and thin), `skew` the same along a diagonal. */
	flat: number;
	flatSpeed: number;
	skew: number;
	skewSpeed: number;
	pressFlat: number;
	pressSkew: number;
	crouch: number;
	hop: number;
	grounded: number;
	onFloor: boolean;
	touching: boolean;
	scale: number;
	/** Off the pile: it floats on a spring to this place and nothing touches it. */
	target?: { x: number; y: number; scale: number };
};

export type Pile = { bodies: Body[]; width: number; height: number; floor: boolean };

export const BOT_SIZE = 112;
const PILE_SCALE = 0.78;
const RADIUS = BOT_SIZE * PILE_SCALE * 0.42;
const FEET = BOT_SIZE * PILE_SCALE * 0.47;
const GRAVITY = 1900;
const SOFTEST = 0.15;
/** A diagonal squeeze turns a square face into a slanted box, so it stays slight. */
const SLANT = 0.04;

const between = (min: number, max: number) => min + Math.random() * (max - min);
const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

export function dropIn(width: number, place: number): Body {
	return {
		x: RADIUS + place * (width - RADIUS * 2),
		y: -BOT_SIZE * 0.6,
		vx: between(-50, 50),
		vy: between(80, 240),
		angle: between(-0.35, 0.35),
		spin: between(-1, 1),
		flat: 0,
		flatSpeed: 0,
		skew: 0,
		skewSpeed: 0,
		pressFlat: 0,
		pressSkew: 0,
		crouch: 0,
		hop: 0,
		grounded: 0,
		onFloor: false,
		touching: false,
		scale: PILE_SCALE,
	};
}

export function hop(body: Body, speed = between(380, 560)) {
	body.crouch = 0.16;
	body.hop = speed;
}

export function nudge(pile: Pile, from: Body) {
	for (const body of pile.bodies) {
		if (body === from) continue;
		const dx = body.x - from.x || between(-1, 1);
		const push = 40000 / (Math.hypot(dx, body.y - from.y) + 120);
		body.vx += Math.sign(dx) * push;
		body.vy -= push * 0.8;
	}
}

/** Squeezing a body that stands on the floor never lifts its feet. */
export function seenY(pile: Pile, body: Body) {
	return body.y + (pile.height - FEET * (1 - body.flat) - body.y) * body.grounded;
}

/** (nx, ny) points into the body. */
function press(body: Body, nx: number, ny: number, depth: number, closing: number, slip: number, dt: number) {
	const force = Math.max(0, (900 * depth + 16 * depth ** 3) * Math.max(0, 1 + closing * 0.0009) + 30 * closing);
	const rub = clamp(slip * 14, force * 0.4);
	body.vx += (force * nx + rub * ny) * dt;
	body.vy += (force * ny - rub * nx) * dt;
	body.spin += ((rub * 0.7) / RADIUS) * dt;
	const squeeze = (depth / RADIUS) * 0.7;
	body.pressFlat += squeeze * (ny * ny - nx * nx);
	body.pressSkew -= squeeze * 0.6 * nx * ny;
	body.touching = true;
}

function collide(a: Body, b: Body, dt: number) {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const gap = Math.hypot(dx, dy) || 0.01;
	const depth = RADIUS - gap / 2;
	if (depth <= 0) return;
	const nx = dx / gap;
	const ny = dy / gap;
	const vx = b.vx - a.vx;
	const vy = b.vy - a.vy;
	const closing = -(vx * nx + vy * ny) / 2;
	const slip = (vy * nx - vx * ny) / 2;
	press(b, nx, ny, depth, closing, slip, dt);
	press(a, -nx, -ny, depth, closing, slip, dt);
}

function wobble(body: Body, dt: number) {
	const speed = Math.hypot(body.vx, body.vy);
	const stretch = Math.min(0.06, speed / 20000) / (speed * speed || 1);
	const flat = clamp(body.pressFlat, SOFTEST) + stretch * (body.vx ** 2 - body.vy ** 2) + (body.crouch > 0 ? 0.14 : 0);
	const skew = clamp(body.pressSkew, SLANT) + stretch * body.vx * body.vy;
	body.flatSpeed += (900 * (flat - body.flat) - 20 * body.flatSpeed) * dt;
	body.skewSpeed += (900 * (skew - body.skew) - 24 * body.skewSpeed) * dt;
	body.flat = clamp(body.flat + body.flatSpeed * dt, SOFTEST);
	body.skew = clamp(body.skew + body.skewSpeed * dt, SLANT);
}

const STEP = 1 / 240;

export function stepPile(pile: Pile, seconds: number) {
	for (let left = seconds; left > 1e-6; left -= STEP) {
		const dt = Math.min(STEP, left);
		const loose = pile.bodies.filter((body) => !body.target);
		for (const body of pile.bodies) {
			body.pressFlat = 0;
			body.pressSkew = 0;
			body.touching = false;
			body.onFloor = false;
		}
		for (let i = 0; i < loose.length; i++) for (let j = i + 1; j < loose.length; j++) collide(loose[i], loose[j], dt);
		if (pile.floor) {
			for (const body of loose) {
				const down = body.y + FEET - pile.height;
				if (down > 0) {
					press(body, 0, -1, down, body.vy, body.vx - body.spin * RADIUS, dt);
					body.onFloor = true;
				}
				if (body.x < RADIUS) press(body, 1, 0, RADIUS - body.x, -body.vx, 0, dt);
				if (body.x > pile.width - RADIUS) press(body, -1, 0, body.x - pile.width + RADIUS, body.vx, 0, dt);
			}
		}
		for (const body of pile.bodies) {
			if (body.target) {
				body.vx += (150 * (body.target.x - body.x) - 17 * body.vx) * dt;
				body.vy += (150 * (body.target.y - body.y) - 17 * body.vy) * dt;
				body.spin += (110 * -body.angle - 13 * body.spin) * dt;
				body.scale += (body.target.scale - body.scale) * Math.min(1, 9 * dt);
			} else {
				body.vy += GRAVITY * dt;
				if (body.touching) {
					body.vx *= 1 - 2.5 * dt;
					body.spin += (120 * -body.angle - 12 * body.spin) * dt;
				}
			}
			if (body.crouch > 0) {
				body.crouch -= dt;
				if (body.crouch <= 0) {
					body.vy -= body.hop;
					body.flatSpeed -= 2.5;
				}
			}
			body.grounded += ((body.onFloor ? 1 : 0) - body.grounded) * Math.min(1, (body.onFloor ? 30 : 45) * dt);
			body.x += body.vx * dt;
			body.y += body.vy * dt;
			body.angle += body.spin * dt;
			wobble(body, dt);
		}
	}
}

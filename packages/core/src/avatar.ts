// Draws an Otto's robot avatar from its seed (#63): slabs and hinges in one of three body plans, without a face. Not used
// by the app yet: `docs/research/procedural-avatars.md` has the comparison and what to ship.
//
// The same seed must give the same text in every JavaScript engine, so the numbers come from integer arithmetic and a
// table of cosines, and the renderer does the rotating. Any change to what is drawn, or to the order in which numbers are
// taken from the seed, gives every Otto another avatar.

/** What an avatar is built as, chosen from the seed before anything else. */
export const BODY_PLANS = ["arch", "walker", "cantilever"] as const;
export type BodyPlan = (typeof BODY_PLANS)[number];

export interface AvatarOptions {
	/** Every part in one colour, to compare shapes alone. */
	mono?: boolean;
	/** The light strip, on unless `false`. */
	light?: boolean;
}

export interface Avatar {
	plan: BodyPlan;
	/** A whole SVG document that needs nothing else: no script, style, font or link. */
	svg: string;
}

/** The app icon's background and ring colours. */
const TILE = "#14161a";
const LIGHT = "#7cc4ff";
const SLAB = "#e4e8ed";
/** What carries the main slab: legs, column, foot. */
const SUPPORT = "#94a1b2";

/** The angles a leg takes, in degrees, with their cosines: `Math.cos` may differ between engines in its last digits. */
const COSINE = { 0: 1, 20: 0.94, 25: 0.906, 40: 0.766 } as const;
type Lean = keyof typeof COSINE;

/** `degrees` clockwise around a point. */
type Turn = readonly [degrees: number, x: number, y: number];

interface Part {
	kind: "slab" | "support" | "light";
	x: number;
	y: number;
	width: number;
	height: number;
	/** Its corners' radius, 1 unless given. */
	round?: number;
	/** Outermost first, as SVG applies them. */
	turns?: readonly Turn[];
}

/**
 * The avatar of `seed`: 32 lower-case hex digits, as 16 random bytes give. Anything else throws, so a name or an email
 * can't be passed as one by mistake.
 */
export function drawAvatar(seed: string, { mono = false, light = true }: AvatarOptions = {}): Avatar {
	const dice = new Dice(seed);
	const plan = dice.pick(BODY_PLANS);
	const parts = BUILD[plan](dice).filter((part) => light || part.kind !== "light");
	const fill = { slab: SLAB, support: mono ? SLAB : SUPPORT, light: mono ? TILE : LIGHT };
	return {
		plan,
		svg: [
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" role="img">',
			"<title>Robot avatar</title>",
			`<rect width="48" height="48" fill="${TILE}"/>`,
			...parts.map((part) => draw(part, fill[part.kind])),
			"</svg>",
		].join(""),
	};
}

/*
 * The body plans, in a box of 48 by 48: at 24 px, 2 units are a pixel, so upright edges are at even numbers. Every part
 * stays inside the circle that a round avatar cuts out of the box. Later parts are drawn over earlier ones.
 */
const BUILD: Record<BodyPlan, (dice: Dice) => Part[]> = {
	/** A bridge: a lintel on two upright legs, with an open gap between them. */
	arch(dice) {
		const width = dice.even(26, 32);
		const height = dice.even(26, 30);
		const lintel = dice.even(6, 12);
		const inset = dice.pick([0, 0, 2, 4]);
		// The gap stays at least 5 pixels wide at 24 px: less closes up.
		const left = dice.even(6, Math.min(10, width - inset - 14));
		const right = dice.even(4, Math.min(10, width - inset - left - 10));
		// A block on the lintel, towards one end: the arch's shoulder.
		const block = dice.pick([0, 4, 4, 6]);
		const blockWidth = dice.even(8, 14);
		const blockInset = dice.even(2, 6);
		const flip = dice.flip();

		const x = snap(24 - width / 2);
		const top = snap(24 - height / 2);
		const bottom = top + height;
		const deck = top + block;
		const under = deck + lintel;
		const parts: Part[] = [
			{ kind: "support", x: x + inset, y: under - 2, width: left, height: bottom - under + 2 },
			{ kind: "support", x: x + width - right, y: under - 2, width: right, height: bottom - under + 2 },
			{ kind: "slab", x, y: deck, width, height: lintel },
			{ kind: "light", x: x + width - 12, y: deck + 2, width: 8, height: 2 },
		];
		if (block > 0) parts.unshift({ kind: "support", x: x + blockInset, y: top, width: blockWidth, height: block + 2 });
		return flip ? parts.map(mirror) : parts;
	},

	/** A compact body on two legs, each hinged at the hip and the knee. */
	walker(dice) {
		const width = dice.even(16, 22);
		const height = dice.even(12, 16);
		// A turret on the body, towards one end.
		const turret = dice.pick([0, 0, 4]);
		const turretWidth = dice.even(8, 12);
		const flip = dice.flip();

		const x = snap(24 - width / 2);
		const top = turret === 0 ? 10 : 8;
		const deck = top + turret;
		const hip = deck + height - 3;
		const parts: Part[] = [
			...leg(dice, -1, x + 4, hip),
			...leg(dice, 1, x + width - 4, hip),
			{ kind: "slab", x, y: deck, width, height },
			{ kind: "light", x: x + width - 10, y: deck + 2, width: 6, height: 2 },
		];
		if (turret > 0) parts.unshift({ kind: "support", x: x + 2, y: top, width: turretWidth, height: turret + 2 });
		return flip ? parts.map(mirror) : parts;
	},

	/** A long slab that reaches out from a base under one of its ends. */
	cantilever(dice) {
		const width = dice.even(30, 36);
		const slab = dice.even(6, 12);
		const column = dice.even(6, 10);
		const rise = dice.even(8, Math.min(12, 20 - slab));
		const foot = column + dice.even(4, 8);
		const inset = dice.even(2, 6);
		const flip = dice.flip();
		const tilt = dice.pick([-6, -3, 0, 0, 3]);
		// A counterweight on the slab, over the base.
		const block = dice.pick([0, 0, 4]);
		const blockWidth = dice.even(8, 12);

		const x = snap(24 - width / 2);
		const top = snap(24 - (block + slab + rise + 4) / 2) + block;
		const under = top + slab;
		const columnX = x + inset;
		const turns: Turn[] = tilt === 0 ? [] : [[tilt, columnX + column / 2, under]];
		const parts: Part[] = [
			{ kind: "support", x: columnX, y: under - 2, width: column, height: rise + 4 },
			{ kind: "support", x: columnX - 2, y: under + rise, width: foot, height: 4 },
			{ kind: "slab", x, y: top, width, height: slab, turns },
			{ kind: "light", x: x + width - 12, y: top + 2, width: 8, height: 2, turns },
		];
		if (block > 0) {
			parts.unshift({ kind: "support", x: x + 2, y: top - block, width: blockWidth, height: block + 2, turns });
		}
		return flip ? parts.map(mirror) : parts;
	},
};

/** How a leg stands: the angle its thigh leans out by, and the one its shin then turns back by. */
const STANCES: readonly (readonly [thigh: Lean, knee: number, shin: Lean])[] = [
	[20, 0, 20],
	[25, 0, 25],
	[40, 40, 0],
	[25, 50, 25],
	[40, 60, 20],
];

/** A walker's leg from its hip at `x`, `hip` down to the ground, on the left (-1) or right (1) of the body. */
function leg(dice: Dice, side: -1 | 1, x: number, hip: number): Part[] {
	const ground = 38;
	const thigh = 9;
	const [lean, bend, shinLean] = dice.pick(STANCES);
	const knee = hip + thigh;
	const shin = (ground - hip - thigh * COSINE[lean]) / COSINE[shinLean];
	const out: Turn = [-side * lean, x, hip];
	const back: Turn = [side * bend, x, knee];
	return [
		{ kind: "support", x: x - 3, y: knee, width: 6, height: shin, turns: bend === 0 ? [out] : [out, back] },
		{ kind: "support", x: x - 3, y: hip - 3, width: 6, height: thigh + 6, round: 3, turns: [out] },
	];
}

/** `part` on the other side of the box's middle. */
function mirror(part: Part): Part {
	const turns = part.turns?.map(([degrees, x, y]): Turn => [-degrees, 48 - x, y]);
	return { ...part, x: 48 - part.x - part.width, turns };
}

function draw(part: Part, fill: string): string {
	const turns = (part.turns ?? []).map(([degrees, x, y]) => `rotate(${degrees} ${round(x)} ${round(y)})`).join(" ");
	const size = `width="${round(part.width)}" height="${round(part.height)}"`;
	return `<rect x="${round(part.x)}" y="${round(part.y)}" ${size} rx="${part.round ?? 1}" fill="${fill}"${turns && ` transform="${turns}"`}/>`;
}

/** Down to an even number: a whole pixel at 24 px. */
function snap(value: number): number {
	return 2 * Math.floor(value / 2);
}

/** To a tenth of a unit: a twentieth of a pixel at 24 px. */
function round(value: number): number {
	return Math.round(value * 10) / 10;
}

/** Numbers drawn from a seed, by the sfc32 generator: 32-bit integers alone, the seed's 128 bits being its state. */
class Dice {
	#state: [number, number, number, number];

	constructor(seed: string) {
		if (!/^[0-9a-f]{32}$/.test(seed)) throw new RangeError("An avatar's seed is 32 lower-case hex digits");
		const word = (index: number) => Number.parseInt(seed.slice(index * 8, index * 8 + 8), 16) | 0;
		this.#state = [word(0), word(1), word(2), word(3)];
		// Seeds that differ in one digit are unlike each other only after some rounds.
		for (let round = 0; round < 20; round++) this.#next();
	}

	pick<T>(choices: readonly [T, ...T[]] | readonly T[]): T {
		return choices[this.#next() % choices.length] as T;
	}

	/** An even number from `low` to `high`, both even and included. */
	even(low: number, high: number): number {
		return low + 2 * (this.#next() % ((high - low) / 2 + 1));
	}

	flip(): boolean {
		return this.#next() % 2 === 1;
	}

	#next(): number {
		const [a, b, c, count] = this.#state;
		const sum = (((a + b) | 0) + count) | 0;
		this.#state = [b ^ (b >>> 9), (c + (c << 3)) | 0, (((c << 21) | (c >>> 11)) + sum) | 0, (count + 1) | 0];
		return sum >>> 0;
	}
}

import { describe, expect, it } from "vitest";
import { BODY_PLANS, type BodyPlan, drawAvatar } from "../src/avatar.ts";

type Point = readonly [x: number, y: number];

/** The first `count` seeds from 1: unlike random ones, they differ in few digits. */
const seeds = (count: number) =>
	Array.from({ length: count }, (_, index) => (index + 1).toString(16).padStart(32, "0"));

const numberOf = (tag: string, name: string) => Number(new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1]);

/** A drawn `rect` as its corners, once its rotations are applied. */
function corners(tag: string): Point[] {
	const [x, y, width, height] = ["x", "y", "width", "height"].map((name) => numberOf(tag, name)) as [
		number,
		number,
		number,
		number,
	];
	const turns = [...tag.matchAll(/rotate\((\S+) (\S+) (\S+)\)/g)].map((turn) => turn.slice(1).map(Number)).reverse();
	return (
		[
			[x, y],
			[x + width, y],
			[x + width, y + height],
			[x, y + height],
		] satisfies Point[]
	).map((corner) =>
		turns.reduce<Point>(([px, py], [degrees = 0, cx = 0, cy = 0]) => {
			const angle = (degrees * Math.PI) / 180;
			const [dx, dy] = [px - cx, py - cy];
			return [cx + dx * Math.cos(angle) - dy * Math.sin(angle), cy + dx * Math.sin(angle) + dy * Math.cos(angle)];
		}, corner),
	);
}

/** How far two convex shapes reach into each other: along the direction where they do least, and negative when apart. */
function overlap(a: Point[], b: Point[]): number {
	let least = Number.POSITIVE_INFINITY;
	for (const shape of [a, b]) {
		for (const [index, [x, y]] of shape.entries()) {
			const [nextX, nextY] = shape[(index + 1) % shape.length] as Point;
			const length = Math.hypot(nextX - x, nextY - y);
			const along = (points: Point[]) => points.map(([px, py]) => (px * (nextY - y) - py * (nextX - x)) / length);
			const [ours, theirs] = [along(a), along(b)];
			least = Math.min(least, Math.max(...ours) - Math.min(...theirs), Math.max(...theirs) - Math.min(...ours));
		}
	}
	return least;
}

/** The slabs of `seed`'s avatar, without its background and light. */
function slabs(seed: string): Point[][] {
	const [, ...parts] = drawAvatar(seed, { light: false }).svg.match(/<rect[^>]*>/g) ?? [];
	return parts.map(corners);
}

const fills = (svg: string) => new Set([...svg.matchAll(/fill="([^"]*)"/g)].map((match) => match[1]));

describe("drawAvatar", () => {
	it("draws the same text for the same seed, now and in later versions", () => {
		const seed = "9f86d081884c7d659a2feaa0c55ad015";
		expect(drawAvatar(seed)).toEqual(drawAvatar(seed));
		// Kept as text: a change here changes the avatar of every Otto.
		expect(drawAvatar(seed)).toMatchInlineSnapshot(`
			{
			  "plan": "walker",
			  "svg": "<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" role="img"><title>Robot avatar</title><rect width="48" height="48" fill="#14161a"/><rect x="13" y="28" width="6" height="11.2" rx="1" fill="#94a1b2" transform="rotate(20 16 19)"/><rect x="13" y="16" width="6" height="15" rx="3" fill="#94a1b2" transform="rotate(20 16 19)"/><rect x="27" y="28" width="6" height="12.1" rx="1" fill="#94a1b2" transform="rotate(-40 30 19) rotate(40 30 28)"/><rect x="27" y="16" width="6" height="15" rx="3" fill="#94a1b2" transform="rotate(-40 30 19)"/><rect x="12" y="10" width="22" height="12" rx="1" fill="#e4e8ed"/><rect x="24" y="12" width="6" height="2" rx="1" fill="#7cc4ff"/></svg>",
			}
		`);
	});

	it("takes only a random-looking seed: not a name, an email or an ID of another form", () => {
		for (const seed of ["", "Otto", "owner@example.com", "9F86D081884C7D659A2FEAA0C55AD015", `${"0".repeat(32)}\n`]) {
			expect(() => drawAvatar(seed)).toThrow(RangeError);
		}
	});

	it("gives each body plan about a third of the seeds", () => {
		const counts: Record<BodyPlan, number> = { arch: 0, walker: 0, cantilever: 0 };
		for (const seed of seeds(3000)) counts[drawAvatar(seed).plan]++;
		for (const plan of BODY_PLANS) expect(counts[plan], plan).toBeGreaterThan(900);
	});

	it("draws many different robots of each plan", () => {
		const drawn: Record<BodyPlan, Set<string>> = { arch: new Set(), walker: new Set(), cantilever: new Set() };
		for (const seed of seeds(3000)) {
			const { plan, svg } = drawAvatar(seed, { mono: true, light: false });
			drawn[plan].add(svg);
		}
		for (const plan of BODY_PLANS) expect(drawn[plan].size, plan).toBeGreaterThan(500);
	});

	it("keeps every part inside the circle that a round avatar cuts out", () => {
		for (const seed of seeds(5000)) {
			for (const [x, y] of slabs(seed).flat()) {
				expect(Math.hypot(x - 24, y - 24), `${seed} at ${x}, ${y}`).toBeLessThan(23.5);
			}
		}
	});

	it("keeps every part attached to the others", () => {
		for (const seed of seeds(5000)) {
			const [first, ...rest] = slabs(seed);
			const attached = [first as Point[]];
			let apart = rest;
			for (;;) {
				// Touching at a corner isn't enough.
				const joins = apart.filter((slab) => attached.some((other) => overlap(slab, other) >= 1));
				if (joins.length === 0) break;
				attached.push(...joins);
				apart = apart.filter((slab) => !joins.includes(slab));
			}
			expect(apart, seed).toHaveLength(0);
		}
	});

	it("draws in one colour on the background, and without the light strip, when asked", () => {
		for (const seed of seeds(200)) {
			const colour = drawAvatar(seed).svg;
			expect(fills(colour)).toContain("#7cc4ff");
			expect(fills(drawAvatar(seed, { light: false }).svg)).not.toContain("#7cc4ff");
			expect(fills(drawAvatar(seed, { mono: true, light: false }).svg).size).toBe(2);
			// The same robot, whatever it is drawn in.
			const shape = (svg: string) => svg.replace(/ fill="[^"]*"/g, "");
			expect(shape(drawAvatar(seed, { mono: true }).svg)).toBe(shape(colour));
		}
	});

	it("needs nothing else to be drawn: no script, style, font, text or link", () => {
		for (const seed of seeds(200)) {
			const { svg } = drawAvatar(seed);
			const tags = new Set([...svg.matchAll(/<(\w+)/g)].map((tag) => tag[1]));
			expect(tags).toEqual(new Set(["svg", "title", "rect"]));
			expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:|url\(|href|style=|\son\w+=/);
		}
	});
});

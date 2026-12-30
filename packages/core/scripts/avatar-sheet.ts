// Draws the sample avatars and their contact sheet into `docs/research/avatars/` (#63): `npm run avatars -w @otto/core`.
// Run it again after any change to `src/avatar.ts`: `packages/host-cloudflare/test/avatars.e2e.test.ts` fails until the
// files match. Another directory can be given: `node packages/core/scripts/avatar-sheet.ts <directory>`.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type AvatarOptions, BODY_PLANS, type BodyPlan, drawAvatar } from "../src/avatar.ts";

/** The seeds 1 to 20, whatever they give: none was picked for its looks, or left out. */
const SAMPLES = Array.from({ length: 20 }, (_, index) => {
	const seed = (index + 1).toString(16).padStart(32, "0");
	return { seed, label: String(index + 1).padStart(2, "0"), plan: drawAvatar(seed).plan };
});

const PLANS: Record<BodyPlan, { name: string; shape: string }> = {
	arch: { name: "Arch", shape: "a bridge with an open gap" },
	walker: { name: "Walker", shape: "a compact body on hinged legs" },
	cantilever: { name: "Cantilever", shape: "a long slab over an offset base" },
};

/** The phone app's colours: `packages/phone/static/app.css`. */
const DARK = {
	bg: "#14161a",
	fg: "#e8e6e3",
	muted: "#9aa0a6",
	owner: "#1f3a5f",
	otto: "#23262c",
	accent: "#7cc4ff",
	line: "#5f646a",
};
const LIGHT: typeof DARK = {
	bg: "#fafafa",
	fg: "#1b1c1e",
	muted: "#5f6368",
	owner: "#dbeafe",
	otto: "#eceff1",
	accent: "#0b57d0",
	line: "#9a9da1",
};

const WIDTH = 800;
const CENTRED = { anchor: "middle" } as const;
/** Monochrome with the light strip off: shape alone. */
const SHAPE: AvatarOptions = { mono: true, light: false };

const out = resolve(process.argv[2] ?? fileURLToPath(new URL("../../../docs/research/avatars", import.meta.url)));
mkdirSync(out, { recursive: true });
for (const { seed, label, plan } of SAMPLES)
	writeFileSync(join(out, `${plan}-${label}.svg`), `${drawAvatar(seed).svg}\n`);
writeFileSync(join(out, "contact-sheet.svg"), contactSheet());

function contactSheet(): string {
	const body: string[] = [];
	let y = 0;
	const section = (height: number, draw: (top: number) => string[]) => {
		body.push(...draw(y));
		y += height;
	};
	section(68, (top) => [
		text(20, top + 32, "Robot avatars from seeds 1 to 20", { size: 20, weight: 600 }),
		text(20, top + 54, "View at 100%: the small ones are 24 px. Numbers are seeds.", { fill: DARK.muted }),
	]);
	for (const plan of BODY_PLANS) section(262, (top) => planRows(plan, top));
	section(190, crops);
	section(250, (top) => [chat(DARK, 20, top), chat(LIGHT, 410, top)]);
	section(310, (top) => [settings(DARK, 20, top), settings(LIGHT, 410, top)]);
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${y}" viewBox="0 0 ${WIDTH} ${y}" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif">`,
		"<title>Contact sheet of Otto's robot avatars</title>",
		'<defs><clipPath id="round"><circle cx="24" cy="24" r="24"/></clipPath><clipPath id="square"><rect width="48" height="48" rx="10"/></clipPath></defs>',
		`<rect width="${WIDTH}" height="${y}" fill="#2f333a"/>`,
		...body,
		"</svg>",
		"",
	].join("\n");
}

/** Every sample of `plan`: large and at 24 px, in colour, then as shapes alone. */
function planRows(plan: BodyPlan, top: number): string[] {
	const samples = SAMPLES.filter((sample) => sample.plan === plan);
	const { name, shape } = PLANS[plan];
	const row = (label: string, y: number, size: number, options?: AvatarOptions) => [
		text(20, y + size / 2 + 4, label, { fill: DARK.muted, size: 12 }),
		...samples.map(({ seed }, index) => avatar(seed, 150 + index * 80 - size / 2, y, size, { options })),
	];
	return [
		text(20, top + 18, name, { size: 16, weight: 600 }),
		text(114, top + 18, shape, { fill: DARK.muted }),
		...samples.map(({ label }, index) =>
			text(150 + index * 80, top + 40, label, { ...CENTRED, fill: DARK.muted, size: 11 }),
		),
		...row("Colour", top + 46, 64),
		...row("24 px", top + 118, 24),
		...row("Shape alone", top + 150, 64, SHAPE),
		...row("24 px", top + 222, 24, SHAPE),
	];
}

/** What a round avatar cuts off, by how large the robot is drawn in it. */
function crops(top: number): string[] {
	const kinds = [
		{ name: "Drawn to fit the circle", note: "as generated: nothing cut" },
		{ name: "Drawn to fill the box", note: "a round crop cuts wide bodies", viewBox: "5 5 38 38" },
		{ name: "The same, rounded square", note: "larger, and not shadcn's shape", viewBox: "5 5 38 38", clip: "square" },
	] satisfies (Frame & { name: string; note: string })[];
	const shown = BODY_PLANS.map((plan) => SAMPLES.find((sample) => sample.plan === plan)?.seed ?? "");
	return [
		text(20, top + 18, "Crop", { size: 16, weight: 600 }),
		...kinds.flatMap((kind, index) => {
			const x = 20 + index * 260;
			const frame: Frame = kind;
			return [
				text(x, top + 42, kind.name),
				text(x, top + 60, kind.note, { fill: DARK.muted, size: 12 }),
				...shown.flatMap((seed, column) => [
					avatar(seed, x + column * 72, top + 72, 64, frame),
					avatar(seed, x + 20 + column * 72, top + 144, 24, frame),
				]),
			];
		}),
	];
}

/** Otto's lines with the avatar beside them, at phone width. */
function chat(theme: typeof DARK, x: number, top: number): string {
	const seed = SAMPLES[0]?.seed ?? "";
	const line = (y: number, height: number, size: number, words: string[], shown = true) => [
		avatar(seed, 12, y, size, { fallback: theme, shown }),
		`<rect x="${20 + size}" y="${y}" width="${296 - size}" height="${height}" rx="12" fill="${theme.otto}"/>`,
		text(32 + size, y + 18, "Otto", { fill: theme.muted, size: 12, weight: 600 }),
		...words.map((said, index) => text(32 + size, y + 38 + index * 20, said, { fill: theme.fg, size: 15 })),
	];
	return panel(theme, x, top, 234, [
		`<rect x="110" y="12" width="246" height="34" rx="12" fill="${theme.owner}"/>`,
		text(122, 34, "What is waiting for me?", { fill: theme.fg, size: 15 }),
		...line(56, 68, 24, ["Two tickets: #56 is ready to", "merge, #57 has a question."]),
		...line(132, 48, 24, ["No image yet: the fallback."], false),
		...line(188, 36, 32, []),
		text(108, 206, "shadcn's default size, 32 px", { fill: theme.fg, size: 13 }),
	]);
}

/** The form of Settings → Character (#62), with a preview above the name. */
function settings(theme: typeof DARK, x: number, top: number): string {
	const button = (at: number, width: number, label: string) => [
		`<rect x="${at}" y="12" width="${width}" height="44" rx="22" fill="none" stroke="${theme.accent}"/>`,
		text(at + width / 2, 39, label, { ...CENTRED, fill: theme.fg, size: 15 }),
	];
	return panel({ ...theme, bg: theme.otto }, x, top, 290, [
		...button(12, 68, "Back"),
		text(92, 40, "Character", { fill: theme.fg, size: 18, weight: 600 }),
		...button(296, 72, "Close"),
		avatar(SAMPLES[0]?.seed ?? "", 12, 76, 96, { fallback: theme }),
		text(124, 112, "This Otto's avatar", { fill: theme.fg, size: 15, weight: 600 }),
		text(124, 134, "It stays the same when the", { fill: theme.muted, size: 14 }),
		text(124, 152, "name changes.", { fill: theme.muted, size: 14 }),
		text(12, 206, "Name", { fill: theme.fg, size: 16, weight: 600 }),
		`<rect x="12" y="214" width="356" height="44" rx="12" fill="${theme.bg}" stroke="${theme.line}"/>`,
		text(24, 241, "Otto", { fill: theme.fg, size: 16 }),
		text(12, 277, "At most 32 characters.", { fill: theme.muted, size: 14 }),
	]);
}

function panel(theme: typeof DARK, x: number, top: number, height: number, content: string[]): string {
	const back = `<rect width="380" height="${height}" rx="12" fill="${theme.bg}"/>`;
	return [`<g transform="translate(${x} ${top})">`, back, ...content, "</g>"].join("\n");
}

interface Frame {
	options?: AvatarOptions;
	viewBox?: string;
	clip?: "round" | "square";
	/** The theme of the initial under the image, drawn when given. */
	fallback?: typeof DARK;
	/** Whether the image is there, over the fallback. */
	shown?: boolean;
}

/**
 * shadcn Avatar's anatomy, by its `data-slot` names: a root that clips to a circle (`rounded-full overflow-hidden`),
 * holding the image, or an initial until there is one.
 */
function avatar(seed: string, x: number, y: number, size: number, frame: Frame = {}): string {
	const { options, viewBox = "0 0 48 48", clip = "round", fallback, shown = true } = frame;
	const image = drawAvatar(seed, options).svg.replace(
		'viewBox="0 0 48 48"',
		`data-slot="avatar-image" width="48" height="48" viewBox="${viewBox}"`,
	);
	const initial =
		fallback &&
		`<g data-slot="avatar-fallback"><rect width="48" height="48" fill="${fallback.line}"/>${text(24, 32, "O", { ...CENTRED, fill: fallback.bg, size: 22, weight: 600 })}</g>`;
	return `<g data-slot="avatar" transform="translate(${x} ${y}) scale(${size / 48})" clip-path="url(#${clip})">${shown ? image : initial}</g>`;
}

interface TextStyle {
	fill?: string;
	size?: number;
	weight?: number;
	anchor?: "start" | "middle";
}

function text(x: number, y: number, words: string, style: TextStyle = {}): string {
	const { fill = DARK.fg, size = 13, weight = 400, anchor = "start" } = style;
	return `<text x="${x}" y="${y}" fill="${fill}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${words}</text>`;
}

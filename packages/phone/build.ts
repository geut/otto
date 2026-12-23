// Builds the phone app into `dist/`, which the Worker serves as its assets behind Access: the page, styles and manifest
// as they are, the script bundled for browsers, and the PNG icons drawn here (no image files in the repo).
// Run by wrangler's `build.command` (`wrangler dev`, `wrangler deploy`), once per e2e run by its `globalSetup`
// (`packages/host-cloudflare/test/build-phone.ts`), or by `npm run build`.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = join(here, "dist");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of readdirSync(join(here, "static"))) copyFileSync(join(here, "static", file), join(out, file));

// The page's script, and the service worker (`/sw.js`, at the root so its scope is the whole app). The worker carries
// its notifications' icon in itself, as a `data:` PNG: a push may come after the owner's Access login ended, when a
// fetch of `/icon-192.png` would get Access's login page instead.
await build({
	define: { NOTIFICATION_ICON: JSON.stringify(`data:image/png;base64,${icon(96).toString("base64")}`) },
	entryPoints: [
		{ in: join(here, "src/main.ts"), out: "app" },
		{ in: join(here, "src/sw.ts"), out: "sw" },
	],
	outdir: out,
	bundle: true,
	format: "esm",
	platform: "browser",
	target: ["es2022", "safari16"],
	minify: true,
	legalComments: "none",
	logLevel: "warning",
});

for (const [name, size] of [
	["icon-192.png", 192],
	["icon-512.png", 512],
	["apple-touch-icon.png", 180],
] as const) {
	writeFileSync(join(out, name), icon(size));
}

/** Otto's icon at `size` pixels: a ring on a dark square, as `static/icon.svg`, with room for a maskable crop. */
function icon(size: number): Buffer {
	const background = [0x14, 0x16, 0x1a];
	const ring = [0x7c, 0xc4, 0xff];
	const centre = size / 2;
	const radius = (150 / 512) * size;
	const half = (28 / 512) * size;
	const rows: Buffer[] = [];
	for (let y = 0; y < size; y++) {
		const row = Buffer.alloc(1 + size * 3);
		for (let x = 0; x < size; x++) {
			const distance = Math.hypot(x + 0.5 - centre, y + 0.5 - centre);
			// Antialiased edge: the share of the pixel inside the ring's stroke.
			const cover = Math.max(0, Math.min(1, half + 0.5 - Math.abs(distance - radius)));
			for (let c = 0; c < 3; c++) {
				row[1 + x * 3 + c] = Math.round((background[c] ?? 0) * (1 - cover) + (ring[c] ?? 0) * cover);
			}
		}
		rows.push(row);
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header[8] = 8; // bit depth
	header[9] = 2; // truecolour
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(rows))),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

function chunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

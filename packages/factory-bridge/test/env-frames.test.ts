// What a pi-env daemon says, masked frame by frame: synthetic frames and secrets.
import { describe, expect, it } from "vitest";
import { frameMasker } from "../src/env-frames.ts";
import { Redactor } from "../src/redact.ts";

const TOKEN = "0123456789abcdef".repeat(2);
const SYNC = Buffer.from(`PI-ENV ${TOKEN}\n`);
const SECRET = "fct_frames-secret-0123456789";
const ACCESS = "acc/ess+secret=0123456789";
const RESULT = 2;
const ERROR = 3;
const EVENT = 4;
const PING = 6;
const stars = (text: string) => "*".repeat(Buffer.byteLength(text));

const redactor = new Redactor();
redactor.add(SECRET);
redactor.add(ACCESS);

function frame(type: number, id: number, json: unknown, payload: Uint8Array | string = "") {
	const text = Buffer.from(typeof json === "string" ? json : JSON.stringify(json));
	const bytes = Buffer.from(payload);
	const head = Buffer.alloc(13);
	head.writeUInt32BE(9 + text.length + bytes.length, 0);
	head.writeUInt8(type, 4);
	head.writeUInt32BE(id, 5);
	head.writeUInt32BE(text.length, 9);
	return Buffer.concat([head, text, bytes]);
}

/** The frames in `bytes`, as pi-env's client reads them: each must fill its length exactly. */
function parse(bytes: Buffer) {
	const frames = [];
	for (let at = 0; at < bytes.length; ) {
		const end = at + 4 + bytes.readUInt32BE(at);
		expect(end).toBeLessThanOrEqual(bytes.length);
		const jsonEnd = at + 13 + bytes.readUInt32BE(at + 9);
		frames.push({
			type: bytes.readUInt8(at + 4),
			id: bytes.readUInt32BE(at + 5),
			json: JSON.parse(bytes.toString("utf8", at + 13, jsonEnd)),
			payload: bytes.toString("utf8", jsonEnd, end),
		});
		at = end;
	}
	return frames;
}

/** What goes to Otto of the daemon's `chunks`, its sync line first. */
function masked(...chunks: Uint8Array[]) {
	const push = frameMasker(TOKEN, redactor.mask);
	return Buffer.concat([SYNC, ...chunks].flatMap((chunk) => push(chunk)));
}
const framesOf = (...chunks: Uint8Array[]) => parse(masked(...chunks).subarray(SYNC.length));

describe("frameMasker", () => {
	it("masks a secret in a file's bytes at the same length, and leaves the rest", () => {
		const file = `a=1\ntoken=${SECRET}\nñ=${encodeURIComponent(ACCESS)}\nend`;
		const [read] = framesOf(frame(RESULT, 7, {}, file));
		expect(read).toEqual({
			type: RESULT,
			id: 7,
			json: {},
			payload: `a=1\ntoken=${stars(SECRET)}\nñ=${stars(encodeURIComponent(ACCESS))}\nend`,
		});
	});

	it("masks a command's output events", () => {
		const event = { kind: "output", stream: "stderr" };
		expect(framesOf(frame(EVENT, 3, event, `${ACCESS} ${SECRET}\n`))).toEqual([
			{ type: EVENT, id: 3, json: event, payload: `${stars(ACCESS)} ${stars(SECRET)}\n` },
		]);
	});

	it("masks names, paths and error messages, and a listing's records", () => {
		const listing = `d${SECRET}\0f${SECRET}/a.txt\0`;
		const badName = Buffer.concat([Buffer.from([0xff]), Buffer.from(SECRET)]);
		const entry = { name: `\ufffd${SECRET}`, raw: [...badName], info: { kind: "file", size: 12 } };
		const failure = { code: "ENOENT", message: `no such file: /x/${SECRET}`, path: `/x/${SECRET}` };
		// JSON may escape any character: the secret's string is masked, not its text.
		const escaped = `{"note":"/x/\\u0066${SECRET.slice(1)}"}`;
		const frames = framesOf(
			frame(RESULT, 1, { count: 2, truncated: false }, listing),
			frame(RESULT, 2, { entries: [entry], done: true }),
			frame(ERROR, 3, failure),
			frame(RESULT, 4, escaped),
		);
		expect(frames.map(({ json }) => json)).toEqual([
			{ count: 2, truncated: false },
			{
				entries: [{ ...entry, name: `\ufffd${stars(SECRET)}`, raw: [0xff, ...Buffer.from(stars(SECRET))] }],
				done: true,
			},
			{ code: "ENOENT", message: `no such file: /x/${stars(SECRET)}`, path: `/x/${stars(SECRET)}` },
			{ note: `/x/${stars(SECRET)}` },
		]);
		expect(frames[0]?.payload).toBe(`d${stars(SECRET)}\0f${stars(SECRET)}/a.txt\0`);
	});

	it("keeps a listing record's kind when it would complete a secret with the name after it", () => {
		// "f" (a file) and the name's start spell the secret, which the name then holds whole.
		const name = `${SECRET.slice(1)}-${SECRET}`;
		const [listed] = framesOf(frame(RESULT, 1, { count: 2, truncated: false }, `f${name}\0dsrc\0`));
		expect(listed?.payload).toBe(`f${SECRET.slice(1)}-${stars(SECRET)}\0dsrc\0`);
	});

	it("rewrites only the strings that hold a secret, and leaves the rest of the JSON byte for byte", () => {
		const json = (name: string, raw: string) =>
			`{ "ino": 18446744073709551615, "at": 1.0, "b": "\\u0061\\/ñ", "name": "${name}", "raw" : [255, ${raw}] }`;
		const list = (text: string) => [...Buffer.from(text)].join(", ");
		const bytes = frame(RESULT, 1, json(SECRET, list(SECRET)), "x");
		const expected = frame(RESULT, 1, json(stars(SECRET), list(stars(SECRET))), "x");
		expect(masked(bytes).toString()).toBe(Buffer.concat([SYNC, expected]).toString());
	});

	it.each([
		["home", { home: `/home/${SECRET}`, tmpdir: "/tmp", cwd: "/x" }],
		["temporary directory", { home: "/home/me", tmpdir: `/tmp/${SECRET}`, cwd: "/x" }],
		["drive's directory", { home: "C:\\me", driveCwds: { "=C:": `C:\\${SECRET}` } }],
		["resolved path", { path: `/x/${SECRET}` }],
	])("answers with an error, not a masked address, when a %s holds a secret", (_what, json) => {
		expect(framesOf(frame(RESULT, 9, json))).toEqual([
			{
				type: ERROR,
				id: 9,
				json: { code: "EACCES", message: expect.stringContaining("holds one of the bridge's secrets") },
				payload: "",
			},
		]);
	});

	it("masks a frame however it is split across chunks, and gives it once it is whole", () => {
		const bytes = Buffer.concat([
			SYNC,
			frame(RESULT, 1, { note: SECRET }, `x ${SECRET} y`),
			frame(PING, 0, {}),
			frame(EVENT, 2, { kind: "output" }, SECRET),
		]);
		const whole = Buffer.concat(frameMasker(TOKEN, redactor.mask)(bytes));
		expect(whole.length).toBe(bytes.length);
		expect(whole.includes(SECRET)).toBe(false);
		for (const size of [1, 2, 13, 50]) {
			const push = frameMasker(TOKEN, redactor.mask);
			const out: Uint8Array[] = [];
			for (let at = 0; at < bytes.length; at += size) out.push(...push(bytes.subarray(at, at + size)));
			expect(Buffer.concat(out).equals(whole), `chunks of ${size}`).toBe(true);
		}
	});

	it("passes frames without a secret byte for byte, binary data and JSON's own spelling included", () => {
		const binary = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) % 256);
		const spaced = '{ "size": 18446744073709551615, "name": "\\u0061" }';
		const bytes = Buffer.concat([frame(RESULT, 1, spaced, binary), frame(PING, 0, {})]);
		expect(masked(bytes).equals(Buffer.concat([SYNC, bytes]))).toBe(true);
	});

	it("drops what comes before the sync line", () => {
		const push = frameMasker(TOKEN, redactor.mask);
		expect(push(Buffer.from(`noise ${SECRET}\nPI-E`))).toEqual([]);
		expect(Buffer.concat(push(SYNC.subarray(4))).equals(SYNC)).toBe(true);
	});

	it.each([
		["a length too short for a frame", Buffer.from([0, 0, 0, 8])],
		["a length past the limit", Buffer.from([1, 0, 0, 1])],
		["JSON longer than the frame", Buffer.from([0, 0, 0, 9, 2, 0, 0, 0, 1, 0, 0, 0, 5])],
		["JSON that doesn't parse", frame(RESULT, 1, "{")],
	])("throws on %s", (_what, bytes) => expect(() => masked(bytes)).toThrow());
});

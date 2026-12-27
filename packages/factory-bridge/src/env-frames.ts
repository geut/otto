// The bridge's secrets, masked in what a pi-env daemon says before it goes to Otto. The daemon's stdout is its sync line,
// then binary frames (node_modules/@earendil-works/pi-env/docs/protocol.md):
//
//   u32 length (of what follows), u8 type, u32 id, u32 jsonLength, JSON, payload    (big-endian, at most 16 MiB)
//
// File contents, listed paths and command output are payload bytes; names, paths and error messages are JSON strings.
// A path the client works with is never masked: its result becomes an error (`addresses`).
// Best effort: a secret that is encoded, or split across two frames (two reads, two output events), gets through.

/** The bytes with each secret masked at the same length (`Redactor.mask`); the same array when there is none in them. */
export type Mask = (bytes: Uint8Array) => Uint8Array;

/** `length` counts what follows it: at least the type, id and jsonLength, and at most this much. */
const MAX_LENGTH = 16 * 1024 * 1024;
const LENGTH_BYTES = 4;
/** The type, id and jsonLength. */
const HEAD_BYTES = 9;

/**
 * Takes the stdout of the daemon serving `token` chunk by chunk, and gives the whole frames each chunk completes, masked.
 * What comes before the sync line is dropped, as pi-env's client drops it. Throws on bytes that aren't a frame: what
 * can't be read can't be masked, so nothing after them may go to Otto.
 */
export function frameMasker(token: string, mask: Mask): (chunk: Uint8Array) => Uint8Array[] {
	const sync = Buffer.from(`PI-ENV ${token}\n`);
	let synced = false;
	let chunks: Uint8Array[] = [];
	let size = 0;
	/** How many bytes are needed before there is more to do: a big frame's chunks are joined once, not one by one. */
	let needed = 0;
	return (chunk) => {
		chunks.push(chunk);
		size += chunk.length;
		if (size < needed) return [];
		let buffered = Buffer.concat(chunks);
		const out: Uint8Array[] = [];
		if (!synced) {
			const at = buffered.indexOf(sync);
			synced = at !== -1;
			if (synced) {
				out.push(sync);
				buffered = buffered.subarray(at + sync.length);
			} else {
				// The end may be the start of the line.
				buffered = buffered.subarray(Math.max(0, buffered.length - sync.length + 1));
			}
		}
		needed = 0;
		while (synced && buffered.length >= LENGTH_BYTES) {
			const length = buffered.readUInt32BE(0);
			if (length < HEAD_BYTES || length > MAX_LENGTH) throw new Error("not a pi-env frame");
			needed = LENGTH_BYTES + length;
			if (buffered.length < needed) break;
			out.push(maskFrame(buffered.subarray(0, needed), mask));
			buffered = buffered.subarray(needed);
			needed = 0;
		}
		chunks = [buffered];
		size = buffered.length;
		return out;
	};
}

const RESULT = 2;
const ERROR = 3;
const PATH_HIDDEN =
	"The laptop can't do this: a path it needs (the home or temporary directory, say) holds one of the bridge's secrets, " +
	"so Otto can't be told it.";

function maskFrame(frame: Buffer, mask: Mask): Uint8Array {
	const jsonStart = LENGTH_BYTES + HEAD_BYTES;
	const jsonEnd = jsonStart + frame.readUInt32BE(jsonStart - 4);
	if (jsonEnd > frame.length) throw new Error("not a pi-env frame");
	const json = frame.subarray(jsonStart, jsonEnd);
	const payload = frame.subarray(jsonEnd);
	const value: unknown = JSON.parse(json.toString("utf8"));
	const result = frame.readUInt8(LENGTH_BYTES) === RESULT && typeof value === "object" ? value : null;
	if (result !== null && addresses(result).some((path) => holdsSecret(path, mask))) {
		const error = Buffer.from(JSON.stringify({ code: "EACCES", message: PATH_HIDDEN }));
		return withBody(frame, ERROR, error, new Uint8Array());
	}
	const maskedJson = maskJson(json, mask);
	// Only a `listFiles` result has a count and whether it was cut short.
	const listing = result !== null && "count" in result && "truncated" in result;
	const maskedPayload = listing ? maskListing(payload, mask) : mask(payload);
	if (maskedJson === json && maskedPayload === payload) return frame;
	return withBody(frame, frame.readUInt8(LENGTH_BYTES), maskedJson, maskedPayload);
}

/** `frame` (its request id) as a `type` with this JSON and payload. */
function withBody(frame: Buffer, type: number, json: Uint8Array, payload: Uint8Array): Buffer {
	const head = Buffer.from(frame.subarray(0, LENGTH_BYTES + HEAD_BYTES));
	head.writeUInt32BE(HEAD_BYTES + json.length + payload.length, 0);
	head.writeUInt8(type, LENGTH_BYTES);
	head.writeUInt32BE(json.length, LENGTH_BYTES + HEAD_BYTES - 4);
	return Buffer.concat([head, json, payload]);
}

const holdsSecret = (text: string, mask: Mask) => {
	const bytes = Buffer.from(text);
	return mask(bytes) !== bytes;
};

/**
 * The paths in a result that pi-env's client works with rather than shows: `hello`'s directories, which it resolves
 * `~` and temporary names against, and the `path` of `realpath` and `mkdtemp`. Masked, one would name another place, and
 * a write would land there; so a result with a secret in one becomes an error instead.
 */
function addresses(result: object): string[] {
	const { home, tmpdir, cwd, driveCwds, path } = result as Record<string, unknown>;
	const drives = typeof driveCwds === "object" && driveCwds !== null ? Object.values(driveCwds) : [];
	return [home, tmpdir, cwd, path, ...drives].filter((value) => typeof value === "string");
}

/** A `listFiles` payload: for each entry a kind byte, its path and a NUL. Only the paths are masked. */
function maskListing(payload: Uint8Array, mask: Mask): Uint8Array {
	let out: Uint8Array | undefined;
	for (let start = 0; start < payload.length; ) {
		const nul = payload.indexOf(0, start);
		const end = nul === -1 ? payload.length : nul;
		const path = payload.subarray(start + 1, end);
		const masked = mask(path);
		if (masked !== path) {
			out ??= Uint8Array.from(payload);
			out.set(masked, start + 1);
		}
		start = end + 1;
	}
	return out ?? payload;
}

/** A name that isn't valid UTF-8, which `readdir` gives as a list of its bytes too; or any string. */
const RAW_OR_STRING = /"raw"\s*:\s*\[([\d\s,]*)\]|"[^"\\]*(?:\\.[^"\\]*)*"/g;

/**
 * Each string is masked as a value, since an escape could hide a secret in the text. Only a string that holds one is
 * written again: the rest of the text stays as it is (parsed and serialized, a 64-bit number would be rounded).
 */
function maskJson(json: Buffer, mask: Mask): Buffer {
	let changed = false;
	const masked = (bytes: Uint8Array) => {
		const out = mask(bytes);
		if (out === bytes) return undefined;
		changed = true;
		return Buffer.from(out);
	};
	// As latin1, one character is one byte, and every byte comes back as it was.
	const text = json.toString("latin1").replace(RAW_OR_STRING, (token, raw?: string) => {
		if (raw !== undefined) {
			const out = masked(Uint8Array.from(raw.match(/\d+/g) ?? [], Number));
			let at = 0;
			return out === undefined ? token : token.replace(/\d+/g, () => String(out[at++]));
		}
		const value: string = JSON.parse(Buffer.from(token, "latin1").toString("utf8"));
		const out = masked(Buffer.from(value));
		return out === undefined ? token : Buffer.from(JSON.stringify(out.toString("utf8"))).toString("latin1");
	});
	return changed ? Buffer.from(text, "latin1") : json;
}

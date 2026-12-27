// The bridge's output never shows its secrets: the Access secret and the factory token. Not in a log line, a URL, a
// link frame, or `otto status`. The factory token must never leave this process except as the `Authorization` header of
// a request to the factory, so everything the bridge sends over the link, logs or prints goes through here.
//
// Redaction works on one string value at a time, before any serialization: scrubbing serialized JSON could cut an
// escape in half and corrupt it. Use {@link redactStrings} for a value about to be serialized.

/** `text` with each of `secrets` replaced. */
export function redact(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) if (secret !== "") out = out.split(secret).join("[redacted]");
	return out;
}

/** `text` with each of `secrets` replaced, whatever its letters' case. */
function redactAnyCase(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) {
		if (secret !== "") out = out.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[redacted]");
	}
	return out;
}

/** Shown in place of a path that can't be shown safely. */
export const HIDDEN_PATH = "/[path hidden]";

/**
 * A URL as the bridge shows it: its scheme, host and port, and its path only when the path is exactly as written, so
 * that redacting `secrets` from it is enough. User, password, query and fragment, any of which could carry a
 * credential, are left out. A path the URL parser rewrote (percent escapes, dot segments, backslashes) could hold a
 * secret in a form redaction doesn't match: it is left out too. The host is redacted whatever its case, since the
 * parser lowercases it.
 */
export function displayUrl(url: string, secrets: readonly string[] = []): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// Not a URL: nothing in it can be told safe to show.
		return "[not a URL]";
	}
	const { pathname } = parsed;
	const path = pathname.includes("%") || !url.includes(pathname) ? HIDDEN_PATH : pathname;
	return redactAnyCase(`${parsed.protocol}//${parsed.host}${path}`, secrets);
}

/**
 * Whether `raw`, read as a URL, could carry `secret` anywhere a client would send it. Checks the text as given, the text
 * with what URL parsing strips (tabs, newlines, other controls), and the parsed URL's components, each percent-decoded
 * (repeatedly, so double encoding doesn't hide it). Every decoded form is normalized and parsed again the same way, so
 * a control that decoding reveals inside the secret (`%09`, say) doesn't hide it either. All without regard to case
 * (hosts are lowercased by parsing). Bounded, and fails closed: text that can't be cleared within the bound (a form
 * that would still decode further at `DECODE_ROUNDS`, or more than `MAX_CANDIDATES` forms) counts as holding it.
 */
export function urlHoldsSecret(raw: string, secret: string): boolean {
	const needle = secret.toLowerCase();
	const needles = forms(needle).map((form) => form.toLowerCase());
	const holds = (text: string) => {
		const lower = text.toLowerCase();
		// `+` is a space in a query; a token may hold `+` itself, so check both readings.
		return needles.some((form) => lower.includes(form)) || lower.replaceAll("+", " ").includes(needle);
	};
	// Each form a client could read: as given, without controls, parsed into parts, percent-decoded, and so on again.
	// Bounded: decoding at most `DECODE_ROUNDS` times along any path, and `MAX_CANDIDATES` forms in all.
	const seen = new Set<string>([raw]);
	const queue: Array<[string, number]> = [[raw, 0]];
	/** Queue a form to check. False when there is no room left for a new one: the text can't be cleared. */
	const push = (text: string, rounds: number): boolean => {
		if (seen.has(text)) return true;
		if (seen.size >= MAX_CANDIDATES) return false;
		seen.add(text);
		queue.push([text, rounds]);
		return true;
	};
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		const [text, rounds] = next;
		if (holds(text)) return true;
		const views = [withoutControls(text)];
		try {
			const url = new URL(text);
			views.push(url.href, url.username, url.password, url.host, url.pathname, url.search, url.hash);
		} catch {
			// Not a URL: its other forms are still checked.
		}
		for (const view of views) if (!push(view, rounds)) return true;
		const decoded = percentDecode(text);
		if (decoded === text) continue;
		// Still decoding at the limit: what it would yield is unknown, so it isn't cleared.
		if (rounds >= DECODE_ROUNDS) return true;
		if (!push(decoded, rounds + 1)) return true;
	}
	return false;
}

const DECODE_ROUNDS = 4;
const MAX_CANDIDATES = 512;

/** `text` without the characters URL parsing strips or ignores: C0 controls, space and DEL. */
const withoutControls = (text: string) => [...text].filter((c) => c > " " && c !== "\u007f").join("");

/** Decode every `%XX`, leniently: a malformed escape stays as it is, and the rest still decode. */
function percentDecode(text: string): string {
	if (!/%[0-9a-fA-F]{2}/.test(text)) return text;
	const bytes: number[] = [];
	for (let i = 0; i < text.length; i++) {
		const hex = text.slice(i + 1, i + 3);
		if (text[i] === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
			bytes.push(Number.parseInt(hex, 16));
			i += 2;
		} else {
			bytes.push(...Buffer.from(text[i] ?? "", "utf8"));
		}
	}
	return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Scrubs each secret (as is and URL-encoded) from text the bridge prints, logs or sends. Add secrets as they are known. */
export class Redactor {
	readonly #secrets = new Set<string>();

	add(secret: string | undefined): void {
		if (secret === undefined || secret === "") return;
		for (const form of forms(secret)) this.#secrets.add(form);
	}

	/** Whether `url` could carry one of the secrets, once a client interprets it. */
	readonly inUrl = (url: string): boolean => [...this.#secrets].some((secret) => urlHoldsSecret(url, secret));

	/**
	 * One string value with each secret scrubbed: first every literal and URL-encoded copy, then every word that would
	 * still yield a secret once read as a URL: percent-escaped, split by a tab or newline, or in another case. The text
	 * may be untrusted, such as the factory's answers. Not for serialized JSON: use {@link redactStrings} on the value.
	 */
	readonly redact = (text: string): string => {
		const secrets = [...this.#secrets];
		if (secrets.length === 0) return text;
		let out = text;
		// Longest first, so a secret that contains another is scrubbed whole.
		for (const secret of secrets.sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, "[redacted]");
		return out.replace(WORD, (word) => (secrets.some((secret) => urlHoldsSecret(word, secret)) ? "[redacted]" : word));
	};

	/**
	 * Bytes (a file's, a command's output) with each literal and URL-encoded copy of a secret overwritten with as many
	 * `*`, so offsets and sizes hold. The same array when there is none in them.
	 */
	readonly mask = (bytes: Uint8Array): Uint8Array => {
		const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let out: Buffer | undefined;
		for (const secret of this.#secrets) {
			const { length } = Buffer.from(secret);
			// Searched in the source, not in `out`, so copies that overlap are all found and masked whole.
			for (let at = source.indexOf(secret); at !== -1; at = source.indexOf(secret, at + 1)) {
				out ??= Buffer.from(source);
				out.fill("*", at, at + length);
			}
		}
		return out ?? bytes;
	};
}

/**
 * A word, for redaction: a run between spaces, quotes and brackets. Tabs and newlines don't end a word, because a URL
 * parser drops them, so a token split by one is still read whole.
 */
const WORD = /[^ \f\v\u00a0\u2028\u2029"'`<>()[\]{}]+/g;

/**
 * `value` with every string in it (object keys too) passed through `redact`, ready to be serialized. Only JSON-shaped
 * values are walked: plain objects, arrays and primitives.
 */
export function redactStrings<T>(value: T, redact: (text: string) => string): T {
	return walk(value, redact) as T;
}

function walk(value: unknown, redact: (text: string) => string): unknown {
	if (typeof value === "string") return redact(value);
	if (Array.isArray(value)) return value.map((item) => walk(item, redact));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), walk(item, redact)]));
	}
	return value;
}

const forms = (secret: string) => [...new Set([secret, encodeURIComponent(secret), encodeURI(secret)])];

// What Otto's reads of remote services (GitHub, Notion, Linear) share: the rule for where a token may be sent, the bounds
// on text, quoting, when to retry, and scrubbing a token from a tool's output.

/** Why `raw` can't be the API origin, or the origin. Only `https://`, or `http://` to a loopback address. */
export function checkOrigin(raw: string): { ok: true; origin: string } | { ok: false; reason: string } {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "isn't a URL" };
	}
	const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
	if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) {
		return { ok: false, reason: "must be https://, or http:// to 127.0.0.1 or [::1]" };
	}
	if (url.username !== "" || url.password !== "") return { ok: false, reason: "must hold no credentials" };
	if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) {
		return { ok: false, reason: "must be just an origin: no path, query or fragment" };
	}
	return { ok: true, origin: url.origin };
}

/** `text` cut to `limit` characters, saying how much was cut. */
export function cut(text: string, limit: number): string {
	const chars = [...text];
	if (chars.length <= limit) return text;
	return `${chars.slice(0, limit).join("")}… [cut: ${chars.length - limit} more characters]`;
}

/** A service's text, quoted: a reader sees where it starts and ends, whatever it says. */
export const quoted = (text: string) => JSON.stringify(text);

/** `text` with the token replaced, wherever it shows. */
export function scrub(text: string, secret: string): string {
	return secret === "" ? text : text.split(secret).join("[redacted]");
}

/** This much of a secret at the end of a text is taken for its start; less is little more than its public prefix. */
export const SECRET_START = 8;

/** Where an end of `text` that may be the start of `secret` begins; the text's length when it has none. */
export function secretTail(text: string, secret: string): number {
	for (let n = Math.min(secret.length - 1, text.length); n >= SECRET_START; n--) {
		if (text.endsWith(secret.slice(0, n))) return text.length - n;
	}
	return text.length;
}

/** Whether the owner can open it: a whole web address. */
export const isLink = (url: string) => /^https?:\/\/\S+$/i.test(url) && URL.canParse(url);

/**
 * `value` with the token replaced in every string, keys included, before any of it is cut or quoted: a cut through the
 * token would leave a part the scrub on the tool's output can't recognize.
 */
export function scrubDeep(value: unknown, secret: string): unknown {
	return secret === "" ? value : mapStrings(value, (text) => scrub(text, secret));
}

/** `value` with `map` applied to every string in it, keys included. */
export function mapStrings(value: unknown, map: (text: string) => string): unknown {
	if (typeof value === "string") return map(value);
	if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]));
	}
	return value;
}

/** When a service said to retry, as a UTC time: its `Retry-After`, in seconds or as a date. Else none. */
export function retryAtOf(headers: Headers, now: number): string | undefined {
	const header = headers.get("retry-after");
	if (header === null || header.trim() === "") return undefined;
	const seconds = Number(header);
	const at = Number.isFinite(seconds) ? (seconds >= 0 ? now + seconds * 1000 : Number.NaN) : Date.parse(header);
	// A date past what a Date can hold is no deadline: the failure stands, with no time.
	const date = new Date(at);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

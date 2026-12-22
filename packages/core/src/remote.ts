// What Otto's reads of remote services (GitHub, Notion) share: the rule for where a token may be sent, the bounds on
// text, quoting, and scrubbing a token from a tool's output.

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

// The bridge's output never shows its Access secret: not in a log line, a URL, or `otto status`.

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

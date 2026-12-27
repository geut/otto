import { describe, expect, it } from "vitest";
import { displayUrl, HIDDEN_PATH, Redactor, redactStrings, urlHoldsSecret } from "../src/redact.ts";

const secret = "Sec+ret/0123";

describe("a URL as the bridge shows it", () => {
	it("keeps the scheme, host, port and a plain path, and drops user, password, query and fragment", () => {
		expect(displayUrl("wss://u:p@otto.example.com:8443/bridge?token=x#y")).toBe("wss://otto.example.com:8443/bridge");
		expect(displayUrl("ws://[::1]:9/bridge")).toBe("ws://[::1]:9/bridge");
	});

	it("redacts the secret where it shows as written", () => {
		expect(displayUrl(`wss://otto.example.com/${secret}/bridge`, [secret])).toBe(
			"wss://otto.example.com/[redacted]/bridge",
		);
	});

	it("hides a path that holds a secret in a form redaction can't match", () => {
		const encoded = encodeURIComponent(secret); // Sec%2Bret%2F0123
		for (const url of [
			`wss://otto.example.com/${encoded}/bridge`,
			`wss://otto.example.com/b/${secret.replace("r", "%72")}`,
			`wss://otto.example.com/${secret.replace("+", "%2b")}`,
			// The parser rewrites these: what is shown isn't what was written.
			`wss://otto.example.com\\${secret}`,
			`wss://otto.example.com/${secret} x`,
		]) {
			const shown = displayUrl(url, [secret]);
			expect(shown, url).toBe(`wss://otto.example.com${HIDDEN_PATH}`);
		}
	});

	it("redacts a secret in the host whatever its case, since the parser lowercases it", () => {
		expect(displayUrl("wss://ABCsecret.example.com/bridge", ["ABCsecret"])).toBe("wss://[redacted].example.com/bridge");
	});

	it("shows nothing of a string that isn't a URL", () => {
		expect(displayUrl(`not a url ${secret}`, [secret])).toBe("[not a URL]");
	});
});

describe("urlHoldsSecret", () => {
	const SECRET = "fct_url-secret-token-0123456789";
	it.each([
		["as is", `ws://h/b?t=${SECRET}`],
		["split by a tab", `ws://h/b?t=fct_url-secret\t-token-0123456789`],
		["split by a newline", `ws://h/b?t=fct_url-\nsecret-token-0123456789`],
		["with escaped unreserved characters", `ws://h/b?t=%66ct_url-secret-token-0123456789`],
		["double-escaped", `ws://h/b?t=%2566ct_url-secret-token-0123456789`],
		["in the path", `ws://h/${SECRET}`],
		["in the host, lowercased", `ws://${SECRET.toUpperCase()}.example/b`],
		["as userinfo", `ws://${SECRET}@h/b`],
		["in the fragment", `ws://h/b#${SECRET}`],
		// Decoding reveals a control inside the token, which parsing the decoded URL then strips.
		["split by an escaped tab", "ws://h/b?t=fct_url-secret%09-token-0123456789"],
		["split by an escaped newline in the path", "ws://h/fct_url-%0Asecret-token-0123456789"],
		["split by a double-escaped tab", "ws://h/b?t=fct_url-secret%2509-token-0123456789"],
		["split by an escaped tab, the whole URL escaped", "ws%3A%2F%2Fh%2Ffct_url-secret%09-token-0123456789"],
	])("finds the token %s", (_how, url) => expect(urlHoldsSecret(url, SECRET)).toBe(true));

	it("lets a URL without it through", () => expect(urlHoldsSecret("ws://127.0.0.1:8787/bridge", SECRET)).toBe(false));

	it("fails closed on a form still decoding at the limit, token or not", () => {
		// Escaped five and eight times over: past four decoding rounds.
		for (const depth of [5, 8]) {
			expect(urlHoldsSecret(`ws://h/b?t=%${"25".repeat(depth)}66ct_url-secret-token-0123456789`, SECRET)).toBe(true);
		}
		// Nothing of the token in it, but it can't be cleared within the bound: withheld all the same.
		expect(urlHoldsSecret(`ws://h/b?t=%${"25".repeat(6)}20`, SECRET)).toBe(true);
		// Ordinary escapes clear well within it.
		expect(urlHoldsSecret("ws://h/a%20b?q=100%2525", SECRET)).toBe(false);
	});
});

describe("Redactor", () => {
	it("scrubs a URL that yields the secret once decoded", () => {
		const redactor = new Redactor();
		redactor.add("fct_redactor-secret-0123456789");
		expect(redactor.redact("see https://x.test/?t=%66ct_redactor-secret-0123456789 now")).toBe("see [redacted] now");
		expect(redactor.redact('see "https://x.test/?t=%66ct_redactor-secret-0123456789" now')).toBe(
			'see "[redacted]" now',
		);
		expect(redactor.redact("a fct_redactor-\tsecret-0123456789 b")).toBe("a [redacted] b");
		expect(redactor.redact("a FCT_REDACTOR-SECRET-0123456789 b")).toBe("a [redacted] b");
		expect(redactor.redact("nothing here")).toBe("nothing here");
	});

	it("scrubs a URL whose decoding reveals a control inside the token", () => {
		const redactor = new Redactor();
		const token = "fct_redactor-secret-0123456789";
		redactor.add(token);
		const url = "https://x.test/fct_redactor-%09secret-0123456789";
		// The URL does carry the token: parsing its decoded form strips the tab.
		expect(new URL(decodeURIComponent(url)).pathname).toBe(`/${token}`);
		expect(redactor.redact(`crashed at ${url} today`)).toBe("crashed at [redacted] today");
	});

	it("scrubs each secret, as is and URL-encoded", () => {
		const redactor = new Redactor();
		redactor.add("a+b/c=d-secret");
		expect(redactor.redact("x a+b/c=d-secret y a%2Bb%2Fc%3Dd-secret z")).toBe("x [redacted] y [redacted] z");
	});
});

describe("Redactor.mask", () => {
	const mask = (secrets: string[], text: string) => {
		const redactor = new Redactor();
		for (const each of secrets) redactor.add(each);
		return Buffer.from(redactor.mask(Buffer.from(text))).toString("utf8");
	};

	it("overwrites each copy with as many bytes, as is and URL-encoded", () => {
		expect(mask(["é+secret"], "a é+secret b %C3%A9%2Bsecret c")).toBe(`a ${"*".repeat(9)} b ${"*".repeat(15)} c`);
	});

	it("masks overlapping secrets whole", () => {
		expect(mask(["one-two", "two-three", "two"], "x one-two-three y")).toBe(`x ${"*".repeat(13)} y`);
	});

	it("gives the same array when there is nothing to mask", () => {
		const redactor = new Redactor();
		redactor.add(secret);
		const bytes = Uint8Array.from([0, 255, 128]);
		expect(redactor.mask(bytes)).toBe(bytes);
	});
});

describe("redactStrings", () => {
	const SECRET = "fct_strings-secret-0123456789";
	const redactor = new Redactor();
	redactor.add(SECRET);

	it("scrubs every string in a value, keys too, and leaves the rest", () => {
		const value = { a: [SECRET, 1, null, true], [`k${SECRET}`]: { b: `x ${SECRET} y` } };
		expect(redactStrings(value, redactor.redact)).toEqual({
			a: ["[redacted]", 1, null, true],
			"k[redacted]": { b: "x [redacted] y" },
		});
	});

	it("keeps a quoted URL with a percent-escaped token valid JSON once serialized, with nothing recoverable", () => {
		const escaped = `%66${SECRET.slice(1).replaceAll("-", "%2D")}`;
		const value = { name: `otto see "https://evil.test/c?t=${escaped}" and the rest`, note: 'a "b" \\ c' };
		const text = JSON.stringify(redactStrings(value, redactor.redact));
		const back = JSON.parse(text);
		expect(back).toEqual({ name: 'otto see "[redacted]" and the rest', note: 'a "b" \\ c' });
		expect(urlHoldsSecret(text, SECRET)).toBe(false);
		expect(decodeURIComponent(text).toLowerCase()).not.toContain(SECRET.toLowerCase());
	});
});

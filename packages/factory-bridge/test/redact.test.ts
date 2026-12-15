import { describe, expect, it } from "vitest";
import { displayUrl, HIDDEN_PATH } from "../src/redact.ts";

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

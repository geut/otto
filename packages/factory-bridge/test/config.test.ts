import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, credentialsPath, DEFAULT_URL, resolveConfig } from "../src/config.ts";

const home = () => mkdtempSync(join(tmpdir(), "otto-config-"));
const withCredentials = (contents: unknown, mode = 0o600) => {
	const dir = home();
	const path = credentialsPath(dir);
	writeFileSync(path, typeof contents === "string" ? contents : JSON.stringify(contents), { mode });
	chmodSync(path, mode);
	return dir;
};
const token = (id: string, secret: string) => ({ "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret });

describe("the bridge's config", () => {
	it("dials local wrangler dev with no token when nothing is configured", () => {
		expect(resolveConfig(home(), {})).toEqual({ url: DEFAULT_URL, headers: {}, clientId: undefined });
	});

	it("takes Otto's URL and the service token from the credentials file", () => {
		const dir = withCredentials({
			url: "wss://otto.example.com/bridge",
			accessClientId: "file-id.access",
			accessClientSecret: "file-secret",
		});
		expect(resolveConfig(dir, {})).toEqual({
			url: "wss://otto.example.com/bridge",
			headers: token("file-id.access", "file-secret"),
			clientId: "file-id.access",
		});
	});

	it("lets the environment override the file", () => {
		const dir = withCredentials({
			url: "wss://otto.example.com/bridge",
			accessClientId: "file-id.access",
			accessClientSecret: "file-secret",
		});
		const env = {
			OTTO_URL: "ws://127.0.0.1:9/bridge",
			OTTO_ACCESS_CLIENT_ID: "env-id.access",
			OTTO_ACCESS_CLIENT_SECRET: "env-secret",
		};
		expect(resolveConfig(dir, env)).toEqual({
			url: "ws://127.0.0.1:9/bridge",
			headers: token("env-id.access", "env-secret"),
			clientId: "env-id.access",
		});
		// The URL alone: the file's token still applies.
		expect(resolveConfig(dir, { OTTO_URL: "ws://127.0.0.1:9/bridge" }).headers).toEqual(
			token("file-id.access", "file-secret"),
		);
		// Empty variables count as unset.
		expect(resolveConfig(dir, { OTTO_URL: "", OTTO_ACCESS_CLIENT_ID: "", OTTO_ACCESS_CLIENT_SECRET: "" })).toEqual(
			resolveConfig(dir, {}),
		);
	});

	it("takes the token from the environment with no file", () => {
		const env = { OTTO_URL: "wss://otto.example.com/bridge", OTTO_ACCESS_CLIENT_ID: "id" };
		const config = resolveConfig(home(), { ...env, OTTO_ACCESS_CLIENT_SECRET: "secret" });
		expect(config).toEqual({
			url: "wss://otto.example.com/bridge",
			headers: token("id", "secret"),
			clientId: "id",
		});
		// A token with no URL: the local default is a name, not a loopback address, so it won't carry the token.
		expect(() =>
			resolveConfig(home(), { OTTO_ACCESS_CLIENT_ID: "id", OTTO_ACCESS_CLIENT_SECRET: "the-secret" }),
		).toThrow(new RegExp(`${DEFAULT_URL} isn't encrypted`));
	});

	it("refuses half a token, naming the missing half", () => {
		expect(() => resolveConfig(home(), { OTTO_ACCESS_CLIENT_ID: "id" })).toThrow(
			new ConfigError("OTTO_ACCESS_CLIENT_ID is set but OTTO_ACCESS_CLIENT_SECRET is missing"),
		);
		expect(() => resolveConfig(home(), { OTTO_ACCESS_CLIENT_SECRET: "secret" })).toThrow(
			new ConfigError("OTTO_ACCESS_CLIENT_SECRET is set but OTTO_ACCESS_CLIENT_ID is missing"),
		);
		// Half in the environment doesn't borrow the other half from the file.
		const dir = withCredentials({ accessClientId: "file-id", accessClientSecret: "file-secret" });
		expect(() => resolveConfig(dir, { OTTO_ACCESS_CLIENT_ID: "env-id" })).toThrow(
			/OTTO_ACCESS_CLIENT_SECRET is missing/,
		);
		const half = withCredentials({ accessClientId: "file-id" });
		expect(() => resolveConfig(half, {})).toThrow(/accessClientSecret in .* is missing/);
	});

	it("refuses a token half that can't be a header value, naming the field and not the value", () => {
		for (const secret of ["line\r\nbreak-secret", "space secret", "café-secret"]) {
			let message = "";
			try {
				resolveConfig(home(), { OTTO_ACCESS_CLIENT_ID: "id", OTTO_ACCESS_CLIENT_SECRET: secret });
			} catch (error) {
				message = (error as Error).message;
			}
			expect(message).toContain("OTTO_ACCESS_CLIENT_SECRET has characters");
			expect(message).not.toContain(secret);
		}
		const dir = withCredentials({ accessClientId: "bad\nid", accessClientSecret: "secret" });
		expect(() => resolveConfig(dir, {})).toThrow(/accessClientId in .* has characters/);
	});

	it("sends a token only over TLS, or in the clear to a loopback address", () => {
		const tokenEnv = { OTTO_ACCESS_CLIENT_ID: "id", OTTO_ACCESS_CLIENT_SECRET: "the-secret" };
		for (const url of [
			"ws://otto.example.com/bridge",
			"http://otto.example.com/bridge",
			"ws://10.0.0.5:8787/bridge",
			// Names are resolved, and resolution can point anywhere: only a loopback address counts.
			"ws://localhost:8787/bridge",
			"http://localhost:8787/bridge",
			"ws://otto.localhost/bridge",
			"ws://localhost.example.com/b",
		]) {
			expect(() => resolveConfig(home(), { ...tokenEnv, OTTO_URL: url }), url).toThrow(/isn't encrypted/);
		}
		const file = withCredentials({
			url: "ws://otto.example.com/bridge",
			accessClientId: "id",
			accessClientSecret: "s",
		});
		expect(() => resolveConfig(file, {})).toThrow(/isn't encrypted/);
		for (const url of [
			"wss://otto.example.com/bridge",
			"https://otto.example.com/bridge",
			"ws://127.0.0.1:9/bridge",
			"http://127.0.0.1:9/bridge",
			"ws://[::1]:9/bridge",
		]) {
			expect(resolveConfig(home(), { ...tokenEnv, OTTO_URL: url }).url).toBe(url);
		}
		// A refused URL holding the secret doesn't show it.
		let message = "";
		try {
			resolveConfig(home(), { ...tokenEnv, OTTO_URL: "ws://u:the-secret@otto.example.com/the-secret" });
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("isn't encrypted");
		expect(message).not.toContain("the-secret");
	});

	it("dials any ws:// or http:// alias with no token, as before", () => {
		for (const url of [
			"ws://localhost:8787/bridge",
			"http://localhost:8787/bridge",
			"ws://otto.example.com/bridge",
			"https://otto.example.com/bridge",
		]) {
			expect(resolveConfig(home(), { OTTO_URL: url })).toEqual({ url, headers: {}, clientId: undefined });
		}
		expect(() => resolveConfig(home(), { OTTO_URL: "ftp://otto.example.com/bridge" })).toThrow(/must start with/);
		expect(() => resolveConfig(home(), { OTTO_URL: "not a url" })).toThrow(/isn't a URL/);
	});

	it("refuses a credentials file others can read, without showing the secret", () => {
		const dir = withCredentials({ accessClientId: "id", accessClientSecret: "very-secret" }, 0o644);
		let message = "";
		try {
			resolveConfig(dir, {});
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain("chmod 600");
		expect(message).toContain("644");
		expect(message).not.toContain("very-secret");
	});

	it("refuses a credentials file that isn't a JSON object of strings", () => {
		expect(() => resolveConfig(withCredentials("{ not json"), {})).toThrow(/isn't valid JSON/);
		expect(() => resolveConfig(withCredentials([]), {})).toThrow(/must hold a JSON object/);
		expect(() => resolveConfig(withCredentials({ url: 7 }), {})).toThrow(/url must be a string/);
	});
});

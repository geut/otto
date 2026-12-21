import { describe, expect, it } from "vitest";
import { checkSession, sessionOf } from "../src/session.ts";

describe("whether the owner's Access login holds", () => {
	it("holds when Access lets the request through to the Worker", () => {
		expect(sessionOf({ type: "basic", status: 200 })).toBe("valid");
		expect(sessionOf({ type: "basic", status: 204 })).toBe("valid");
	});

	it("ended when Access redirects to its login page, as a manual-redirect fetch sees it", () => {
		expect(sessionOf({ type: "opaqueredirect", status: 0 })).toBe("ended");
		expect(sessionOf({ type: "basic", status: 302 })).toBe("ended");
	});

	it("ended when Access or the Worker refuses the login: none, expired, or not the owner's", () => {
		expect(sessionOf({ type: "basic", status: 401 })).toBe("ended");
		expect(sessionOf({ type: "basic", status: 403 })).toBe("ended");
	});

	it("is unknown without an answer, or with a server error: taken as Otto out of reach", () => {
		expect(sessionOf(undefined)).toBe("unknown");
		expect(sessionOf({ type: "basic", status: 502 })).toBe("unknown");
		expect(sessionOf({ type: "basic", status: 500 })).toBe("unknown");
	});

	it("asks the app's start URL without following a redirect or using a cached answer", async () => {
		const asked: Array<[string, RequestInit | undefined]> = [];
		const fetcher = (async (url: string, init?: RequestInit) => {
			asked.push([url, init]);
			return { type: "opaqueredirect", status: 0 } as Response;
		}) as typeof fetch;
		expect(await checkSession(fetcher)).toBe("ended");
		expect(asked).toEqual([["/", expect.objectContaining({ redirect: "manual", cache: "no-store" })]]);
		const offline = (async () => {
			throw new TypeError("Failed to fetch");
		}) as typeof fetch;
		expect(await checkSession(offline)).toBe("unknown");
	});

	it("gives up on a request that doesn't answer in time: unknown, and the request is aborted", async () => {
		let aborted = false;
		const stalled = ((_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					aborted = true;
					reject(init.signal?.reason);
				});
			})) as typeof fetch;
		const started = Date.now();
		expect(await checkSession(stalled, "/", 50)).toBe("unknown");
		expect(aborted).toBe(true);
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

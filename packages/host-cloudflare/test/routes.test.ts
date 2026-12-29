import { describe, expect, it } from "vitest";
import { APP_PATHS, appResponse, contentSecurityPolicy, route } from "../src/routes.ts";

const APP = [...APP_PATHS];
const OTTO = "https://otto.example.com";
/** A request for `path` on Otto's hostname; the page's own origin unless `origin` says otherwise. */
const at = (path: string, method = "GET", origin: string | null = OTTO) => ({
	url: new URL(path, OTTO),
	method,
	origin,
});

describe("the Worker's route decision, after Access let the caller through", () => {
	it("serves the app's files to the owner", () => {
		for (const path of APP) {
			expect(route(at(path, "GET"), "owner"), path).toEqual({ to: "app" });
			expect(route(at(path, "HEAD"), "owner"), path).toEqual({ to: "app" });
		}
	});

	it("serves the service worker at /sw.js, as an app file: the owner's only", () => {
		expect(APP_PATHS.has("/sw.js")).toBe(true);
		expect(route(at("/sw.js", "GET"), "owner")).toEqual({ to: "app" });
		expect(route(at("/sw.js", "GET"), "bridge")).toMatchObject({ to: "refuse", status: 403 });
	});

	it("serves the font of Otto's lines at its exact path, as an app file: the owner's only", () => {
		expect(route(at("/GeistMarkdown.woff2"), "owner")).toEqual({ to: "app" });
		expect(route(at("/GeistMarkdown.woff2"), "bridge")).toMatchObject({ to: "refuse", status: 403 });
		for (const path of ["/geistmarkdown.woff2", "/GeistMarkdown.ttf", "/OFL.txt"]) {
			expect(route(at(path), "owner"), path).toMatchObject({ to: "refuse", status: 404 });
		}
	});

	it("never serves the app's files to the bridge's token", () => {
		for (const path of APP) expect(route(at(path, "GET"), "bridge"), path).toMatchObject({ to: "refuse", status: 403 });
	});

	it("serves the app in local development, where every caller is taken for the bridge", () => {
		expect(route(at("/", "GET"), "bridge", true)).toEqual({ to: "app" });
		expect(route(at("/app.js", "GET"), "bridge", true)).toEqual({ to: "app" });
	});

	it("takes only GET and HEAD for the app's files", () => {
		expect(route(at("/", "POST"), "owner")).toMatchObject({ to: "refuse", status: 405 });
	});

	it("links the owner at /chord only from Otto's own origin, exactly", () => {
		expect(route(at("/chord"), "owner")).toEqual({ to: "object" });
		for (const origin of [
			null,
			"https://evil.example.com",
			"https://sub.otto.example.com",
			"http://otto.example.com",
			"https://otto.example.com:8443",
			"null",
		]) {
			expect(route(at("/chord", "GET", origin), "owner"), String(origin)).toEqual({
				to: "refuse",
				status: 403,
				message: "The owner links at /chord only from Otto's page",
			});
		}
	});

	it("links the bridge's token at /chord whatever its origin: no page can send the token", () => {
		expect(route(at("/chord", "GET", null), "bridge")).toEqual({ to: "object" });
		expect(route(at("/chord", "GET", "https://evil.example.com"), "bridge")).toEqual({ to: "object" });
	});

	it("links the owner and the bridge at /chord", () => {
		expect(route(at("/chord", "GET"), "owner")).toEqual({ to: "object" });
		expect(route(at("/chord", "GET"), "bridge")).toEqual({ to: "object" });
	});

	it("keeps /bridge for the bridge only", () => {
		expect(route(at("/bridge", "GET"), "bridge")).toEqual({ to: "object" });
		expect(route(at("/bridge", "GET"), "owner")).toEqual({
			to: "refuse",
			status: 403,
			message: "Only the bridge links at /bridge",
		});
	});

	it("answers 404 for any other path, to the owner and the bridge alike", () => {
		for (const path of ["/index.html", "/debug", "/chord/", "/bridge/x", "/app.js.map", "/../wrangler.jsonc", "/x"]) {
			expect(route(at(path, "GET"), "owner"), path).toMatchObject({ to: "refuse", status: 404 });
			expect(route(at(path, "GET"), "bridge"), path).toMatchObject({ to: "refuse", status: 404 });
		}
	});
});

describe("the app's responses", () => {
	it("send a CSP allowing only the page's own files and a WebSocket to its own host", () => {
		const csp = contentSecurityPolicy(new URL("https://otto.example.com/"));
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).not.toContain("unsafe-inline");
		expect(csp).not.toContain("unsafe-eval");
		expect(csp).toContain("connect-src 'self' wss://otto.example.com");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("img-src 'self' blob:;");
		expect(contentSecurityPolicy(new URL("http://127.0.0.1:8787/"))).toContain(
			"connect-src 'self' ws://127.0.0.1:8787",
		);
	});

	it("allow exactly the page's own sources, fonts included, and nothing looser", () => {
		expect(contentSecurityPolicy(new URL("https://otto.example.com/")).split("; ")).toEqual([
			"default-src 'none'",
			"script-src 'self'",
			"style-src 'self'",
			"img-src 'self' blob:",
			"font-src 'self'",
			"manifest-src 'self'",
			"connect-src 'self' wss://otto.example.com",
			"base-uri 'none'",
			"form-action 'none'",
			"frame-ancestors 'none'",
		]);
	});

	it("let the page show `blob:` images, and only the service worker `data:` ones: its notifications' icon", () => {
		const worker = contentSecurityPolicy(new URL("https://otto.example.com/sw.js"));
		expect(worker).toContain("img-src 'self' data:;");
		expect(worker).not.toContain("blob:");
		for (const path of ["/", "/app.js", "/index.html"]) {
			expect(contentSecurityPolicy(new URL(path, "https://otto.example.com")), path).toContain("img-src 'self' blob:;");
		}
	});

	it("keep the asset's body, status and type, and add the security headers", async () => {
		const asset = new Response("<!doctype html>", { status: 200, headers: { "Content-Type": "text/html" } });
		const response = appResponse(asset, new URL("https://otto.example.com/"));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("<!doctype html>");
		expect(response.headers.get("Content-Type")).toBe("text/html");
		expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
	});
});

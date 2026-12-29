// Where a verified request goes: the bridge's link, a Chord link to Otto's Conversation, or the phone app's files.
// Decided only after `authorize` let the caller through, and pure (no Cloudflare imports), so Node's unit tests run it.
import type { Role } from "./access.ts";

/**
 * The phone app's files, as the build writes them: the page, its script and styles, the font of Otto's lines, its
 * manifest and icons, and its service worker (`/sw.js`, at the root so its scope is the whole app). Nothing else of
 * the build is served.
 */
export const APP_PATHS: ReadonlySet<string> = new Set([
	"/",
	"/app.js",
	"/app.css",
	"/GeistMarkdown.woff2",
	"/sw.js",
	"/manifest.webmanifest",
	"/icon.svg",
	"/icon-192.png",
	"/icon-512.png",
	"/apple-touch-icon.png",
]);

export type Route =
	/** Hand the request (an upgrade) to Otto's object. */
	| { readonly to: "object" }
	/** Serve the phone app's file at this path. */
	| { readonly to: "app" }
	| { readonly to: "refuse"; readonly status: 403 | 404 | 405; readonly message: string };

/** The request a route is decided for: its URL, method, and `Origin` header (`null` when it has none). */
export type RouteRequest = { readonly url: URL; readonly method: string; readonly origin: string | null };

/**
 * Where a request from `role` goes. `local` is local development without Access, where every caller is taken for the
 * bridge and may open the app too.
 *
 * - `/bridge`: the bridge's always-on link, for the bridge only.
 * - `/chord`: a Chord link to Otto's Conversation: `otto tui` with the bridge's token, or the owner's phone app. The
 *   owner's login rides on Access's cookie, which a browser also sends with an upgrade another page starts (another
 *   origin on the same site, say), so the owner's request must come from Otto's own origin, exactly: its `Origin`
 *   header is the request's own scheme, host and port. The bridge presents its service token, which no page can send.
 * - the app's files: the owner only (GET or HEAD).
 * - anything else: 404.
 */
export function route({ url, method, origin }: RouteRequest, role: Role, local = false): Route {
	const { pathname } = url;
	if (pathname === "/bridge") {
		return role === "bridge" ? { to: "object" } : refuse(403, "Only the bridge links at /bridge");
	}
	if (pathname === "/chord") {
		if (role === "owner" && origin !== url.origin)
			return refuse(403, "The owner links at /chord only from Otto's page");
		return { to: "object" };
	}
	if (!APP_PATHS.has(pathname)) return refuse(404, "Not found");
	if (role !== "owner" && !local) return refuse(403, "Only Otto's owner opens the app");
	if (method !== "GET" && method !== "HEAD") return refuse(405, "Method not allowed");
	return { to: "app" };
}

const refuse = (status: 403 | 404 | 405, message: string): Route => ({ to: "refuse", status, message });

/**
 * The page's Content Security Policy at `url`: its own script, styles, images, font and manifest, a WebSocket to its
 * own host (named, for browsers whose `'self'` doesn't cover `wss:`), and nothing else: no inline script or style, no
 * frames, no forms posted anywhere. The service worker (`/sw.js`) is allowed by `script-src 'self'`, which `worker-src`
 * falls back to. Its images may also be `blob:` ones, which only the page itself can make: those of the owner's lines,
 * from the bytes Otto sends it over `/chord`. The worker's own policy (its response's) also takes `data:` images: its notifications' icon is a
 * `data:` PNG it carries, since a push may come after the owner's login ended, when `/icon-192.png` can't be fetched.
 */
export function contentSecurityPolicy(url: URL): string {
	const socket = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
	return [
		"default-src 'none'",
		"script-src 'self'",
		"style-src 'self'",
		url.pathname === "/sw.js" ? "img-src 'self' data:" : "img-src 'self' blob:",
		"font-src 'self'",
		"manifest-src 'self'",
		`connect-src 'self' ${socket}`,
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join("; ");
}

/**
 * The app file's response with the headers it always carries: the CSP, no sniffing or framing, no referrer, and no
 * shared caching (it sits behind Access).
 */
export function appResponse(asset: Response, url: URL): Response {
	const response = new Response(asset.body, asset);
	const { headers } = response;
	headers.set("Content-Security-Policy", contentSecurityPolicy(url));
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("Cache-Control", "private, no-cache");
	return response;
}

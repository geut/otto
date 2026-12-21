// Whether the owner's Access login still holds. A browser WebSocket refused by Access shows no status (only a failed
// connection), so after a link drops the phone asks its own origin a plain request that doesn't follow redirects: Access
// answers one without a current login with a redirect to its login page (an opaque redirect to the page) or 401, and
// lets one with a login through to the Worker. Pure over `fetch`, so Node's unit tests drive it with fakes.

/**
 * - `valid`: Access let the request through: the login holds, and a link that can't open means Otto can't be reached.
 * - `ended`: Access wants a login: the owner must go through Access again before the phone can link.
 * - `unknown`: no answer (offline, say): taken as Otto can't be reached, and asked again on the next drop.
 */
export type Session = "valid" | "ended" | "unknown";

/** What the decision reads of a response: a `fetch` with `redirect: "manual"` gives an opaque redirect for a redirect. */
export type Answer = { readonly type: string; readonly status: number };

/** What a response, or none (`undefined`: the request failed), says about the owner's login. */
export function sessionOf(answer: Answer | undefined): Session {
	if (answer === undefined) return "unknown";
	// Access's redirect to its login page; 401 from Access, or from the Worker for a missing or expired login; 403 is
	// another person's login, which must log in as the owner.
	if (answer.type === "opaqueredirect" || (answer.status >= 300 && answer.status < 400)) return "ended";
	if (answer.status === 401 || answer.status === 403) return "ended";
	if (answer.status >= 200 && answer.status < 300) return "valid";
	return "unknown";
}

/** The page the phone asks, and goes to to log in again: the app's start URL, which Access guards. */
export const START_URL = "/";

/**
 * Asks `url` on the page's origin, with its cookies, never following a redirect or using a cached answer. A request
 * that doesn't answer within `timeoutMs` is aborted: `unknown`.
 */
export async function checkSession(
	fetcher: typeof fetch = fetch,
	url: string = START_URL,
	timeoutMs = 5_000,
): Promise<Session> {
	try {
		const response = await fetcher(url, {
			method: "HEAD",
			redirect: "manual",
			credentials: "same-origin",
			cache: "no-store",
			signal: AbortSignal.timeout(timeoutMs),
		});
		return sessionOf(response);
	} catch {
		return sessionOf(undefined);
	}
}

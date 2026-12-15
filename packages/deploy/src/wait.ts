// After `wrangler deploy --domain`, Cloudflare takes a little while to put the hostname's DNS record and certificate
// in place. Any HTTP answer (Access's login redirect, typically) means it is there.

/** Whether `https://<hostname>/` answers within `timeoutMs`. */
export async function waitForHost(hostname: string, timeoutMs: number, everyMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			await fetch(`https://${hostname}/`, { redirect: "manual", signal: AbortSignal.timeout(everyMs) });
			return true;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, everyMs));
		}
	}
	return false;
}

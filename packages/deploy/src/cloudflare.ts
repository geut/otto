// The few Cloudflare API calls setup and teardown make, straight over HTTP. The API token lives only in this object's
// memory: it goes out in the Authorization header and nowhere else, never in a message.

export const DEFAULT_API_BASE_URL = "https://api.cloudflare.com/client/v4";

type ApiError = { code?: number; message?: string };
type Envelope<T> = { success?: boolean; result?: T; errors?: ApiError[] };

/** A Cloudflare API call that failed: its method and path, HTTP status, and Cloudflare's own errors. */
export class CloudflareError extends Error {
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly errors: readonly ApiError[];

	constructor(method: string, path: string, status: number, errors: readonly ApiError[]) {
		const detail = errors.length
			? errors.map((e) => `${e.code !== undefined ? `[${e.code}] ` : ""}${e.message ?? "no message"}`).join("; ")
			: "no error detail";
		super(`Cloudflare API ${method} ${path} failed (HTTP ${status}): ${detail}`);
		this.method = method;
		this.path = path;
		this.status = status;
		this.errors = errors;
	}
}

export type Organization = { auth_domain?: string; strict_service_token_auth?: boolean; name?: string };
export type IdentityProvider = { id: string; type: string; name?: string };
export type ServiceToken = { id: string; client_id: string; name?: string };
export type NewServiceToken = ServiceToken & { client_secret: string };
export type Rule = Record<string, Record<string, string>>;
export type Policy = { id?: string; name?: string; decision: string; include: Rule[]; precedence?: number };
export type AccessApp = {
	id: string;
	aud: string;
	name?: string;
	domain?: string;
	type?: string;
	session_duration?: string;
	allowed_idps?: string[];
	policies?: Policy[];
};
/** What setup asks Access for: the app's settings, with its policies inline. */
export type AccessAppBody = {
	name: string;
	type: "self_hosted";
	domain: string;
	session_duration: string;
	app_launcher_visible: false;
	allowed_idps: string[];
	policies: Policy[];
};

/** A Worker's custom domain: the hostname it serves, and the Worker (`service`) it serves. */
export type WorkerDomain = { id: string; hostname: string; service: string; environment?: string; zone_id?: string };

/** One of a Worker's bindings, as its settings list them; a `--var` is `plain_text`. */
export type WorkerBinding = { type: string; name: string; text?: string };

export class Cloudflare {
	readonly #token: string;
	readonly #base: string;
	readonly #account: string;

	constructor({ apiToken, accountId, baseUrl }: { apiToken: string; accountId: string; baseUrl?: string }) {
		this.#token = apiToken;
		this.#account = accountId;
		this.#base = (baseUrl || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
	}

	async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
		const full = `/accounts/${this.#account}${path}`;
		let response: Response;
		try {
			response = await fetch(`${this.#base}${full}`, {
				method,
				headers: {
					Authorization: `Bearer ${this.#token}`,
					...(body === undefined ? {} : { "Content-Type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		} catch (error) {
			throw new CloudflareError(method, full, 0, [
				{ message: `can't reach ${this.#base}: ${error instanceof Error ? error.message : String(error)}` },
			]);
		}
		let envelope: Envelope<T> = {};
		try {
			envelope = (await response.json()) as Envelope<T>;
		} catch {}
		if (!response.ok || envelope.success !== true) {
			throw new CloudflareError(method, full, response.status, envelope.errors ?? []);
		}
		return envelope.result as T;
	}

	/** `"deleted"`, or `"gone"` when Cloudflare says it wasn't there (404); any other failure throws. */
	async #delete(path: string): Promise<"deleted" | "gone"> {
		try {
			await this.#call<unknown>("DELETE", path);
			return "deleted";
		} catch (error) {
			if (error instanceof CloudflareError && error.status === 404) return "gone";
			throw error;
		}
	}

	/** `undefined` when Cloudflare says it isn't there (404). */
	async #find<T>(path: string): Promise<T | undefined> {
		try {
			return await this.#call<T>("GET", path);
		} catch (error) {
			if (error instanceof CloudflareError && error.status === 404) return undefined;
			throw error;
		}
	}

	organization = () => this.#call<Organization>("GET", "/access/organizations");
	identityProviders = () => this.#call<IdentityProvider[]>("GET", "/access/identity_providers");

	serviceToken = (id: string) => this.#find<ServiceToken>(`/access/service_tokens/${id}`);
	/** Tokens with exactly this name. */
	serviceTokens = async (name: string) =>
		(
			await this.#call<ServiceToken[]>("GET", `/access/service_tokens?name=${encodeURIComponent(name)}&per_page=1000`)
		).filter((token) => token.name === name);
	createServiceToken = (name: string) =>
		this.#call<NewServiceToken>("POST", "/access/service_tokens", { name, duration: "8760h" });
	/** A new secret for a token whose secret was lost; the old one stops working. */
	rotateServiceToken = (id: string) => this.#call<NewServiceToken>("POST", `/access/service_tokens/${id}/rotate`);

	app = (id: string) => this.#find<AccessApp>(`/access/apps/${id}`);
	/** The apps on this domain. */
	apps = (domain: string) =>
		this.#call<AccessApp[]>("GET", `/access/apps?domain=${encodeURIComponent(domain)}&exact=true&per_page=1000`);
	createApp = (body: AccessAppBody) => this.#call<AccessApp>("POST", "/access/apps", body);
	updateApp = (id: string, body: AccessAppBody) => this.#call<AccessApp>("PUT", `/access/apps/${id}`, body);
	deleteApp = (id: string) => this.#delete(`/access/apps/${id}`);
	deleteServiceToken = (id: string) => this.#delete(`/access/service_tokens/${id}`);

	/** The plain-text vars the Worker with this name was deployed with, or `undefined` when there is no such Worker. */
	workerVars = async (name: string): Promise<Record<string, string> | undefined> => {
		const settings = await this.#find<{ bindings?: WorkerBinding[] }>(
			`/workers/scripts/${encodeURIComponent(name)}/settings`,
		);
		if (!settings) return undefined;
		return Object.fromEntries(
			(settings.bindings ?? []).flatMap((b) => (b.type === "plain_text" ? [[b.name, b.text ?? ""]] : [])),
		);
	};
	/** The Workers custom domains on this hostname. */
	workerDomains = (hostname: string) =>
		this.#call<WorkerDomain[]>("GET", `/workers/domains?hostname=${encodeURIComponent(hostname)}`);
	deleteWorkerDomain = (id: string) => this.#delete(`/workers/domains/${id}`);
}

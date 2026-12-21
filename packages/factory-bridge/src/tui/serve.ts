// The served side of `otto tui`: Chord's app kit on loopback with the terminal surface, whose host links to Otto's
// object over Chord as its parent link (dialed again after a drop). Its plugin serves `OttoView`: the bridge's copy of
// the object's Conversation, and whether Otto can be reached.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "@earendil-works/chord/app";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Dialed, OttoLink } from "./otto-link.ts";
import type { Reach } from "./v1.ts";
import * as v1 from "./v1.ts";
import type * as v1server from "./v1-server.ts";

export { chordUrl, type DialOptions, dialOtto } from "../dial.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export type TuiServerOptions = {
	/** The app kit's data directory (its owner token file, its store). */
	readonly dataDir: string;
	/** Opens a Chord link to Otto's object: at start, and again after every drop until `close`. */
	readonly dial: () => Dialed;
	/** The port to listen on, on 127.0.0.1: a free one by default. */
	readonly port?: number;
	/** The first wait before dialing Otto again after a drop (doubling up to `retryMaxMs`). */
	readonly retryMinMs?: number;
	readonly retryMaxMs?: number;
	readonly onError: (error: string) => void;
	/** Each change of whether Otto can be reached. */
	readonly onReach?: (reach: Reach) => void;
};

export type TuiServer = {
	/** The app's server, for Chord's TUI launcher: `http://127.0.0.1:<port>`. */
	readonly url: string;
	/** The owner's token file (mode 0600): the launcher's credentials, or `Authorization: Bearer` on `/chord`. */
	readonly ownerTokenFile: string;
	/**
	 * Resolves once the terminal's base bundle is built. If it failed to build (reported through `onError`), the server
	 * is closed, its link to Otto too, and this rejects.
	 */
	readonly ready: Promise<void>;
	/** Whether Otto can be reached now, and since when. */
	readonly reach: () => Reach;
	/** Stops redialing, closes the link to Otto, then the server. */
	close(): Promise<void>;
};

/** Starts the bridge's app server and links it to Otto, dialing again after drops, until `close`. */
export async function serveTui(options: TuiServerOptions): Promise<TuiServer> {
	const otto = new OttoLink({
		dial: options.dial,
		...(options.retryMinMs === undefined ? {} : { retryMinMs: options.retryMinMs }),
		...(options.retryMaxMs === undefined ? {} : { retryMaxMs: options.retryMaxMs }),
		onReach: options.onReach,
		onError: options.onError,
	});
	// This server's own module for `@otto/factory-bridge/v1/server`: its plugin reads this link.
	const server: typeof v1server = { otto };
	const app = await startServer<v1.BridgePrincipal>(
		{
			name: "otto",
			dataDir: options.dataDir,
			// Shipped with the bridge: listed once, never watched.
			root: { path: here("./plugins"), installed: true },
			listen: { host: "127.0.0.1", port: options.port ?? 0 },
			api: { name: "@otto/factory-bridge", versions: ["v1"], modules: { "@otto/factory-bridge/v1": v1 } },
			kinds: {
				server: { platform: "node", packages: { "@otto/factory-bridge/v1/server": server } },
				tui: { platform: "node" },
			},
			principal: { server: { kind: "server" }, owner: { kind: "owner" } },
			tui: { entry: here("./main.ts") },
			onError: (error) => options.onError(`${error.kind}: ${describe(error.error)}`),
		},
		context,
	);
	// Dialed after the server is up. If the first dial throws (an `OTTO_URL` with an unsupported scheme, say), nothing
	// is left listening.
	try {
		otto.start(app.host);
	} catch (error) {
		try {
			await otto.close();
		} finally {
			await app.close(context);
		}
		throw error;
	}
	let stopped: Promise<void> | undefined;
	const close = () =>
		(stopped ??= (async () => {
			await otto.close();
			await app.close(context);
		})());
	// The app kit settles `basesBuilt` also when a base failed (reported, `base_build`), leaving `tui.base` unset.
	const ready = app.basesBuilt.then(async () => {
		// Closed before the bundle was built (the owner quit early): nothing failed.
		if (app.tui?.base !== undefined || stopped !== undefined) return;
		await close();
		throw new Error("Chord's terminal bundle for the TUI did not build (the error is above); otto tui stopped.");
	});
	return {
		url: new URL(app.ownerLink()).origin,
		ownerTokenFile: app.ownerTokenFile,
		ready,
		reach: () => otto.reach,
		close,
	};
}

function describe(error: unknown): string {
	if (error instanceof Error) return error.message;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/** Where `otto tui` keeps the app kit's data under the Otto home. */
export const tuiDataDir = (home: string) => join(home, "tui");

#!/usr/bin/env node
// otto: the factory bridge's command line.
import { homedir } from "node:os";
import { join } from "node:path";
import { CREDENTIALS_FILE, resolveConfig } from "./config.ts";
import { Journal } from "./journal.ts";
import { Link } from "./link.ts";
import { checkSocketPath, LinkNotRunning, linkStatus, sayThroughLink, serveLocal } from "./local.ts";
import { displayUrl, redact } from "./redact.ts";
import { ensureTuiNode } from "./tui/node.ts";

const USAGE = `Usage:
  otto link          Link this factory to Otto and keep it linked. Serves \`otto say\` on this machine.
  otto say <text>    Say a line to Otto through the running link, and print its answer.
  otto status        Show whether the link is up.
  otto tui           Open the Conversation with Otto in this terminal. Needs Node 26.5.1 or later.
  otto tui --serve   Serve the TUI without opening it, for a Chord client with the owner token (any Node 24).

Environment:
  OTTO_URL                   Otto's bridge endpoint (default ws://localhost:8787/bridge, for \`wrangler dev\`). \`otto tui\`
                             links to Otto's Chord endpoint on the same origin (/chord).
  OTTO_ACCESS_CLIENT_ID      The bridge's Cloudflare Access service token: its client ID...
  OTTO_ACCESS_CLIENT_SECRET  ...and its secret. Set both or neither; sent on every connection, over wss:// (or ws:// to 127.0.0.1 or [::1]).
  OTTO_HOME                  Where the bridge keeps its journal, socket, credentials and TUI data (default ~/.otto)

\`otto link\` and \`otto tui\` read Otto's URL and the service token from $OTTO_HOME/${CREDENTIALS_FILE} (owner-only,
mode 0600), as setup writes it; the environment variables above override it. With no token, they dial without one.
`;

const home = process.env.OTTO_HOME || join(homedir(), ".otto");
const socketPath = join(home, "link.sock");

const logLine = (line: string) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);

async function link(): Promise<void> {
	const { url: dial, headers, clientId } = resolveConfig(home);
	const secret = headers["CF-Access-Client-Secret"];
	const log = (line: string) => logLine(secret ? redact(line, [secret]) : line);
	let reachable = true;
	const link = new Link({
		url: dial,
		headers,
		journal: new Journal(join(home, "journal.json")),
		log,
		onStatus: (status) => {
			if (status === "online") {
				log(`linked to Otto at ${url}`);
				reachable = true;
			}
			if (status === "offline" && reachable) {
				log("Otto can't be reached; trying again until it can");
				reachable = false;
			}
		},
	});
	// Otto's URL as it may be shown: no credentials in it.
	const url = link.url;
	const server = await serveLocal(link, socketPath);
	link.start();
	log(`connecting to ${url}${clientId ? ` with Access service token ${clientId}` : ""}`);
	const stop = () => {
		link.stop();
		server.close();
		process.exit(0);
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

async function say(text: string): Promise<number> {
	const outcome = await sayThroughLink({
		socketPath,
		text,
		onEvent: (event) => {
			if (event.type === "said" && event.status !== "online") {
				process.stderr.write("(Otto can't be reached right now; your line waits in the bridge until it can.)\n");
			}
		},
	});
	if (outcome.kind === "answer") {
		process.stdout.write(`${outcome.text}\n`);
		return 0;
	}
	process.stderr.write(`Otto didn't answer: ${outcome.reason}${outcome.detail ? `: ${outcome.detail}` : ""}\n`);
	return 1;
}

async function status(): Promise<number> {
	const { status, url, pending } = await linkStatus(socketPath);
	process.stdout.write(`${status} (${url}), ${pending} unanswered\n`);
	return status === "online" ? 0 : 1;
}

/** `otto tui`: Chord's TUI on Otto's Conversation, linked to Otto while it runs. `--serve` serves it without opening it. */
async function tui(args: string[]): Promise<number> {
	const serveOnly = args.includes("--serve");
	if (!serveOnly) {
		try {
			ensureTuiNode();
		} catch (error) {
			process.stderr.write(`${(error as Error).message}\n`);
			return 1;
		}
	}
	// Otto's URL and the bridge's service token, as `otto link` reads them: the TUI's link goes through Access the same way.
	const { url, headers, clientId } = resolveConfig(home);
	const secret = headers["CF-Access-Client-Secret"];
	const log = (line: string) => logLine(secret ? redact(line, [secret]) : line);
	// Loaded only now: `otto link`, `say` and `status` never load Chord's app kit.
	const { chordUrl, dialOtto, serveTui, tuiDataDir } = await import("./tui/serve.ts");
	const endpoint = chordUrl(url);
	const shown = displayUrl(endpoint, secret ? [secret] : []);
	log(`linking the TUI to ${shown}${clientId ? ` with Access service token ${clientId}` : ""}`);
	const server = await serveTui({
		dataDir: tuiDataDir(home),
		dial: () => dialOtto(endpoint, { headers }),
		port: process.env.OTTO_TUI_PORT ? Number(process.env.OTTO_TUI_PORT) : undefined,
		onError: (error) => log(`tui: ${error}`),
		onReach: (reach) => {
			if (reach.state === "up") log(`linked to Otto at ${shown}`);
			if (reach.state === "down") log("Otto can't be reached; trying again until it can");
		},
	});
	const stop = () => server.close();
	// Rejects, the server closed, when the terminal bundle didn't build: `main` prints why and exits 1.
	await server.ready;
	if (serveOnly) {
		log(`serving the TUI at ${server.url} (owner token: ${server.ownerTokenFile})`);
		const quit = () => void stop().then(() => process.exit(0));
		process.once("SIGINT", quit);
		process.once("SIGTERM", quit);
		return -1; // keeps running
	}
	try {
		const { startTerminal } = await import("@earendil-works/chord/tui/launcher");
		const terminal = await startTerminal({
			url: server.url,
			credentials: { kind: "file", path: server.ownerTokenFile },
		});
		return await terminal.exited;
	} finally {
		await stop();
		process.stdin.destroy();
	}
}

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	// `link`, `say` and `status` use the Unix socket; `otto tui` doesn't, so its Node gate is the first thing it checks.
	if (command === "link" || command === "say" || command === "status") checkSocketPath(socketPath);
	switch (command) {
		case "link":
			await link();
			return -1; // keeps running
		case "say": {
			const text = rest.join(" ").trim();
			if (text === "") break;
			return say(text);
		}
		case "status":
			return status();
		case "tui":
			return tui(rest);
		case "help":
		case "--help":
		case "-h":
			process.stdout.write(USAGE);
			return 0;
	}
	process.stderr.write(USAGE);
	return 2;
}

main(process.argv.slice(2)).then(
	(code) => {
		if (code >= 0) process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = error instanceof LinkNotRunning ? 3 : 1;
	},
);

#!/usr/bin/env node
// otto: the factory bridge's command line.
import { homedir } from "node:os";
import { join } from "node:path";
import { CREDENTIALS_FILE, resolveConfig } from "./config.ts";
import { Journal } from "./journal.ts";
import { Link } from "./link.ts";
import { checkSocketPath, LinkNotRunning, linkStatus, sayThroughLink, serveLocal } from "./local.ts";
import { redact } from "./redact.ts";

const USAGE = `Usage:
  otto link          Link this factory to Otto and keep it linked. Serves \`otto say\` on this machine.
  otto say <text>    Say a line to Otto through the running link, and print its answer.
  otto status        Show whether the link is up.

Environment:
  OTTO_URL                   Otto's bridge endpoint (default ws://localhost:8787/bridge, for \`wrangler dev\`)
  OTTO_ACCESS_CLIENT_ID      The bridge's Cloudflare Access service token: its client ID...
  OTTO_ACCESS_CLIENT_SECRET  ...and its secret. Set both or neither; sent on every connection, over wss:// (or ws:// to 127.0.0.1 or [::1]).
  OTTO_HOME                  Where the bridge keeps its journal, socket and credentials (default ~/.otto)

\`otto link\` reads Otto's URL and the service token from $OTTO_HOME/${CREDENTIALS_FILE} (owner-only, mode 0600),
as setup writes it; the environment variables above override it. With no token, it dials without one.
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

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	checkSocketPath(socketPath);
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

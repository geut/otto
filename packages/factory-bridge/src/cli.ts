#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
// otto: the factory bridge's command line.
import { literal } from "@otto/core/conversation";
import { commandOf, runCommand } from "./command.ts";
import { CREDENTIALS_FILE, resolveConfig } from "./config.ts";
import { laptop } from "./daemon.ts";
import { EventState, EventStateError } from "./event-state.ts";
import {
	Factory,
	loadFactoryConfig,
	loadFactoryToken,
	MAKE_A_TOKEN,
	MAX_VIEW_DETAILS,
	MAX_VIEW_PAGES,
	TOKEN_FILE,
} from "./factory.ts";
import { EventFollower } from "./follower.ts";
import { Journal } from "./journal.ts";
import { Link } from "./link.ts";
import { checkSocketPath, LinkNotRunning, linkStatus, sayThroughLink, serveLocal } from "./local.ts";
import { RECONCILE_EVERY_MS, Reconciler, ROUTINE_EVERY_MS, VIEW_TRIES } from "./reconcile.ts";
import { displayUrl, Redactor, redact, urlHoldsSecret } from "./redact.ts";
import { ensureTuiNode } from "./tui/node.ts";

const USAGE = `Usage:
  otto link          Link this factory to Otto and keep it linked. Serves \`otto say\` on this machine.
  otto say <text>    Say a line to Otto through the running link, and print its answer. With no link running, say it
                     straight to Otto's Chord endpoint (on OTTO_URL's origin) instead; nothing waits if Otto is down.
  otto status        Show whether the link is up, the factory and client the bridge reads it as, and whether it
                     follows the factory's events: its last revision, how many judgment events wait, when it
                     last sent Otto a Factory view for its Snapshot, and why the last try sent none, if so.
  otto tui           Open the Conversation with Otto in this terminal. Needs Node 26.5.1 or later.
  otto tui --serve   Serve the TUI without opening it, for a Chord client with the owner token (any Node 24).

Environment:
  OTTO_URL                   Otto's bridge endpoint (default ws://localhost:8787/bridge, for \`wrangler dev\`). \`otto tui\`
                             links to Otto's Chord endpoint on the same origin (/chord).
  OTTO_ACCESS_CLIENT_ID      The bridge's Cloudflare Access service token: its client ID...
  OTTO_ACCESS_CLIENT_SECRET  ...and its secret. Set both or neither; sent on every connection, over wss:// (or ws:// to 127.0.0.1 or [::1]).
  OTTO_HOME                  Where the bridge keeps its journal, event state, socket, credentials, factory token and
                             TUI data (default ~/.otto)
  OTTO_FACTORY_URL           The factory API's origin, no path (default http://127.0.0.1:7731)
  OTTO_ROUTINE_EVERY_MS      At most one Factory view to Otto after routine events this often (default 60000)
  OTTO_RECONCILE_EVERY_MS    A Factory view to Otto at least this often while linked, events or not (default 300000)
  OTTO_FACTORY_TOKEN         The bridge's act token for the factory. Or put it in $OTTO_HOME/${TOKEN_FILE}, a regular
                             file only you can read (mode 0600).

\`otto link\` and \`otto tui\` read Otto's URL and the service token from $OTTO_HOME/${CREDENTIALS_FILE} (owner-only,
mode 0600), as setup writes it; the environment variables above override it. With no token, they dial without one.

\`otto link\` reads and acts on the factory for Otto with its own token, as client otto. Make it once, in the repo that
owns .factory/:
  factory token create otto --scope act
The token stays on this machine: the bridge sends it only as the Authorization header of requests to fixed routes on
OTTO_FACTORY_URL, never to Otto: GET read routes, and the three actions Otto may ask for, each a POST:
  POST /v1/tickets/{key}/replies   answer a ticket's question (factory_reply)
  POST /v1/tickets/{key}/retries   retry a ticket (factory_retry)
  POST /v1/tickets                 start a ticket from an owner/repo#n ref (factory_start)
Each action carries Idempotency-Key (Otto's request ID, so a repeat gets the factory's first result) and
X-Factory-On-Behalf-Of: owner. A read-only token gets the factory's insufficient_scope refusal for actions. Without a
token, says to Otto still work and factory reads and actions are refused. Otto gets an allowlist of the factory's
fields and no structured local paths, but the factory's free text (titles, status reasons, task labels) crosses as it
is and may mention local paths.

Otto can also run a shell command on this machine (laptop_run): \`otto link\` runs it with bash -c in the directory it
was started in, as you, without the bridge's secrets in its environment. It is stopped, with everything it started, when
Otto cancels it or at its deadline, and only the last 16 KB of its output, redacted, go back to Otto. Start \`otto link\`
in the project you want Otto to work in.

Otto reads, lists, writes and edits files there too, and runs quick commands (at most 60 seconds), as you, through a
pi-env daemon \`otto link\` starts when Otto needs it, without the bridge's secrets in its environment. Paths outside
that directory work as well. The factory token and the Access secret are masked with asterisks in what goes back to Otto
(names, contents, output), but not when encoded or split across two reads. On a system pi-env has no daemon for,
\`otto link\` says so and links without these tools.

\`otto link\` keeps each request Otto asks it to run in $OTTO_HOME/journal.json, so it runs it at most once: asked again,
even after a restart, it sends the kept result. A command cut off by a restart reports that its outcome is unknown,
and is not run again.

With the token, \`otto link\` also follows the factory's events (GET /v1/events) and reads the ticket each one names, to
find the judgment events: an agent's question, a failure, a limit reached, a handoff. It keeps the last revision it
handled and the judgment events waiting in $OTTO_HOME/events.json, and resumes after that revision when the stream
drops, goes silent (the laptop slept) or \`otto link\` starts again. Each judgment event goes to Otto as soon as it is
recorded (or once Otto can be reached), and waits there until Otto acknowledges it; Otto posts about it in the
Conversation.

While Otto is linked, \`otto link\` also keeps Otto's Snapshot of the factory current, waking no model: it reads the
Factory view (every open ticket with its links, what each waits on you for, and the running agents) and sends it after
each time Otto welcomes it, once the event stream is back after trouble, after routine events (at most once a minute:
OTTO_ROUTINE_EVERY_MS), and every five minutes anyway (OTTO_RECONCILE_EVERY_MS). A view is at most
${2 * (MAX_VIEW_PAGES + 1) + MAX_VIEW_DETAILS} GETs: up to ${MAX_VIEW_PAGES} pages of 200 open tickets and the agents, both read twice to tell that they are of one moment,
and the details of up to ${MAX_VIEW_DETAILS} tickets that need you (what the others wait for is marked unknown). A read that fails, or
that the factory changed under, is tried up to ${VIEW_TRIES} times and then not sent: Otto keeps the view it has, and
\`otto status\` says why.
`;

const home = process.env.OTTO_HOME || join(homedir(), ".otto");
const socketPath = join(home, "link.sock");

// Every line `otto link`, `say` and `status` print goes through this, so neither the factory token nor the Access
// secret reaches the terminal once known. Each is added as soon as it is read, before anything else is checked.
const redactor = new Redactor();
const print = (stream: NodeJS.WriteStream, text: string) => stream.write(redactor.redact(text));
const logLine = (line: string) => print(process.stderr, `${new Date().toISOString().slice(11, 19)} ${line}\n`);

async function link(): Promise<number> {
	// Whatever fails later, while it runs, is reported here: scrubbed, and with no stack (it could name paths).
	const unexpected = (error: unknown) => {
		logLine(`stopping on an unexpected error: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	};
	process.on("uncaughtException", unexpected);
	process.on("unhandledRejection", unexpected);
	const factoryConfig = loadFactoryConfig(process.env, home, (token) => redactor.add(token));
	const { url: dial, headers, clientId } = resolveConfig(home);
	redactor.add(headers["CF-Access-Client-Secret"]);
	// Checked before anything dials: `nodeSocket` dials the URL as given. Only the factory token is refused here: the
	// Access secret goes to Otto anyway, and a URL holding it is only hidden when shown.
	const { token } = factoryConfig;
	const holdsToken = (url: string) => token !== undefined && urlHoldsSecret(url, token);
	if (holdsToken(dial)) {
		logLine("OTTO_URL contains the factory token: not connecting to it. The token never goes to Otto.");
		return 1;
	}
	// The Access headers go to Otto on every upgrade, before any frame is scrubbed: neither may hold the factory token,
	// and the Access secret may not be part of it (a token pasted into the wrong setting).
	const secret = headers["CF-Access-Client-Secret"];
	if (
		token !== undefined &&
		(Object.values(headers).some(holdsToken) ||
			(secret !== undefined && token.toLowerCase().includes(secret.toLowerCase())))
	) {
		logLine(
			"The Access service token and the factory token overlap: not connecting to Otto. Give each its own value; the factory token never goes to Otto.",
		);
		return 1;
	}
	const log = logLine;
	if (factoryConfig.token === undefined) {
		log(`no factory token: Otto's factory reads and actions will be refused until there is one. ${MAKE_A_TOKEN}`);
		log("Says to Otto still work.");
	}
	let reachable = true;
	const workingDirectory = process.cwd();
	// Taken and read before anything serves or dials: a damaged state file, or another `otto link` that holds it, stops
	// this one here, saying so, before it touches the socket.
	const state = new EventState(join(home, "events.json"));
	const link = new Link({
		url: dial,
		headers,
		journal: new Journal(join(home, "journal.json")),
		// Judgment events wait in the event state until Otto acknowledges them.
		judgments: state,
		log,
		redact: redactor.redact,
		holdsSecret: holdsToken,
		// Otto reads only once linked, and `factory` is made just below.
		read: (name, params) => factory.read(name, params),
		// Factory actions go to the factory with the token; commands run here, in the directory `otto link` started in.
		run: ({ requestId, action, params, deadline }) => {
			if (action === "command") {
				const command = commandOf(params);
				if (command === undefined) return refusedRun("a command run takes one parameter, command: some text");
				return runCommand(command, deadline, { cwd: workingDirectory, redact: link.redact });
			}
			return { result: factory.act(action, params, { requestId, deadline }) };
		},
		// Says here, once, when this machine has no pi-env daemon; the link comes up all the same.
		laptop: laptop({ cwd: workingDirectory, log, mask: redactor.mask }),
		onStatus: (status) => {
			if (status === "online") {
				log(`linked to Otto at ${url}`);
				reachable = true;
				// Without a token there is nothing to read.
				if (factory.hasToken) reconciler.welcomed();
			}
			if (status === "offline" && reachable) {
				log("Otto can't be reached; trying again until it can");
				reachable = false;
			}
		},
	});
	// The link's own redaction (both secrets), which the projection checks a `displayRef` against.
	const factory = new Factory({
		url: factoryConfig.url,
		token: factoryConfig.token,
		redact: link.redact,
		// What the bridge's reads and its follower learn of the factory goes to Otto: now if linked, else after the welcome.
		onReach: (reachable) => link.factoryReach(reachable),
		stampedAt: state.stampedAt,
	});
	// Otto's URL as it may be shown: no credentials in it.
	const url = link.url;
	const reconcileEveryMs = everyMs(process.env.OTTO_RECONCILE_EVERY_MS, RECONCILE_EVERY_MS);
	// Otto's Factory view, kept current whether events come or not.
	const reconciler = new Reconciler({
		read: async (signal) => {
			const got = await factory.view(() => (events.status === "following" ? events.revision : undefined), signal);
			if (!got.ok || signal.aborted) return got;
			try {
				// On disk before Otto has it, so a later `otto link` gives only later times.
				state.stamped(got.view.readAt);
			} catch (error) {
				if (!(error instanceof EventStateError)) throw error;
				return { ok: false, retry: false, why: error.message };
			}
			return got;
		},
		online: () => link.status === "online",
		// With how often one comes at least, so Otto can tell when they stopped.
		send: (view) => link.view({ ...view, everyMs: reconcileEveryMs }),
		failed: () => link.viewFailed(),
		routineEveryMs: everyMs(process.env.OTTO_ROUTINE_EVERY_MS, ROUTINE_EVERY_MS),
		reconcileEveryMs,
		log,
	});
	const events = new EventFollower({
		factory,
		state,
		log,
		redact: link.redact,
		// Sent at once while Otto is linked; otherwise after the next welcome.
		onJudgment: (judgment) => link.judgment(judgment),
		onRoutine: () => reconciler.changed(),
		onReopened: () => reconciler.changed(),
	});
	const server = await serveLocal(link, socketPath, { factory, events, reconciler, redact: redactor.redact, log });
	log(`reading the factory at ${factory.url}`);
	link.start();
	events.start();
	log(`connecting to ${url}${clientId ? ` with Access service token ${clientId}` : ""}`);
	// The event state's lock goes last: until this one is done writing, a new `otto link` is refused at the lock, before
	// it touches the socket. (Taken first, above, so only its holder ever clears a stale socket.)
	const stop = () => {
		reconciler.stop();
		link.stop();
		server.close();
		void events.stop().finally(() => process.exit(0));
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	return -1; // keeps running
}

const refusedRun = (reason: string) => ({
	result: Promise.resolve({ ok: false as const, failure: { kind: "refused" as const, reason } }),
});

/** An interval from the environment: `value` when it is a positive whole number, else `otherwise`. */
function everyMs(value: string | undefined, otherwise: number): number {
	const ms = Number(value);
	return value !== undefined && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(ms) ? ms : otherwise;
}

async function say(text: string): Promise<number> {
	let outcome: Awaited<ReturnType<typeof sayThroughLink>>;
	try {
		outcome = await sayThroughLink({
			socketPath,
			text,
			onEvent: (event) => {
				if (event.type === "said" && event.status !== "online") {
					print(process.stderr, "(Otto can't be reached right now; your line waits in the bridge until it can.)\n");
				}
			},
		});
	} catch (error) {
		if (!(error instanceof LinkNotRunning)) throw error;
		return sayDirect(text);
	}
	if (outcome.kind === "answer") {
		// Literally, as the TUI shows it: Otto's answer can quote stored text (a Fact) whose control characters must not
		// move the cursor, erase or restyle the terminal.
		print(process.stdout, `${literal(outcome.text)}\n`);
		return 0;
	}
	print(process.stderr, `Otto didn't answer: ${outcome.reason}${outcome.detail ? `: ${outcome.detail}` : ""}\n`);
	return 1;
}

/**
 * `otto say` with no `otto link` running: the line goes straight to Otto's Chord endpoint (on `OTTO_URL`'s origin, with
 * the bridge's Access service token, as `otto tui` dials it), so Otto answers what needs no bridge (its GitHub reads,
 * say) while the factory's laptop link is down. Nothing is journaled: when Otto can't be reached, it says so and exits 3.
 */
async function sayDirect(text: string): Promise<number> {
	const { url, headers } = resolveConfig(home);
	redactor.add(headers["CF-Access-Client-Secret"]);
	const { chordUrl, dialOtto } = await import("./dial.ts");
	const { OttoDidNotAnswer, OttoUnreachable, sayOverChord } = await import("./chord-say.ts");
	const endpoint = chordUrl(url);
	try {
		print(process.stdout, `${literal(await sayOverChord({ dial: () => dialOtto(endpoint, { headers }), text }))}\n`);
		return 0;
	} catch (error) {
		if (error instanceof OttoDidNotAnswer) {
			print(process.stderr, `${error.message}\n`);
			return 1;
		}
		if (!(error instanceof OttoUnreachable)) throw error;
		print(
			process.stderr,
			`otto link isn't running, and Otto can't be reached at ${displayUrl(endpoint)} either (${error.message}). Your line wasn't said.\n`,
		);
		return 3;
	}
}

async function status(): Promise<number> {
	const { status, url, pending, factory, events } = await linkStatus(socketPath);
	let text = `${status} (${url}), ${pending} unanswered\n`;
	if (factory !== undefined) {
		const client = factory.client ? `as ${factory.client.name} (scope ${factory.client.scope})` : "";
		text += `factory ${factory.url} ${[client, factory.problem].filter(Boolean).join(", ")}\n`;
	}
	if (events !== undefined) {
		const state = events.status === "no_token" ? "not followed (no factory token)" : events.status.replace("_", " ");
		const revision = events.revision === null ? "no revision yet" : `last revision ${events.revision}`;
		text += `events ${state}, ${revision}, ${events.waiting} judgment ${events.waiting === 1 ? "event waits" : "events wait"}\n`;
		// Without a factory token there is no view to send.
		if (events.status !== "no_token" && events.view !== undefined) {
			const { sentAt, triedAt, problem } = events.view;
			const time = (at: number) => new Date(at).toISOString();
			text += `snapshot ${sentAt === null ? "not updated yet" : `last updated ${time(sentAt)}`}`;
			if (triedAt !== null && problem !== null) text += `; not updated at ${time(triedAt)}: ${problem}`;
			text += "\n";
		}
	}
	print(process.stdout, text);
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
	if (command === "link" || command === "say" || command === "status") {
		// Know the factory token before anything else can fail, so no message shows it. Its file is opened nonblocking,
		// so this never waits. `link` stops on a bad setting when it loads its config; `say` and `status` only load the
		// token to scrub it from what they print. Neither touches the Access credentials: the running link scrubs what it
		// answers them with, and `link` loads them only after its own factory and socket checks.
		try {
			loadFactoryToken(process.env, home, (token) => redactor.add(token));
		} catch {}
		// They use the Unix socket; `otto tui` doesn't, so its Node gate is the first thing it checks.
		checkSocketPath(socketPath);
	}
	switch (command) {
		case "link":
			return link();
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
			print(process.stdout, USAGE);
			return 0;
	}
	print(process.stderr, USAGE);
	return 2;
}

main(process.argv.slice(2)).then(
	(code) => {
		if (code >= 0) process.exitCode = code;
	},
	(error: unknown) => {
		print(process.stderr, `${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = error instanceof LinkNotRunning ? 3 : 1;
	},
);

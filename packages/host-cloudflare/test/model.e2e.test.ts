// End to end for OTTO_MODEL and OTTO_SECOND_OPINION_MODEL: a real workerd under `wrangler dev` hosts Otto with its real models, their provider pointed
// at a fake on loopback. Lines are said with the real `otto say`, or over a Chord link (as `otto tui` says them) to see
// the answer stream. Both fakes always run, so a request to the wrong provider would show.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHost, type Reference, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Conversation, type OttoPrincipal } from "@otto/core/conversation";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { FACTORY_TOKEN, type FakeFactory, startFakeFactory } from "../../factory-bridge/test/fake-factory.ts";
import { startFakeAccess } from "./fake-access.ts";
import { type FakeModels, startFakeAnthropic, startFakeOpenAI } from "./fake-models.ts";
import { cli, freePort, config as hostConfig, root, sleep, start, wranglerBin } from "./processes.ts";

const OPENAI_KEY = "sk-proj-TESTopenaiSECRET0123456789";
const ANTHROPIC_KEY = "sk-ant-api03-TESTanthropicSECRET0123456789";
const DECOY = "DECOYsecret0123456789";
/** Credentials under other names, all of which pi-ai or a provider's SDK reads from `process.env` when it is filled. */
const DECOYS = {
	OPENAI_ADMIN_KEY: `sk-admin-${DECOY}`,
	OPENAI_CUSTOM_HEADERS: `Authorization: Bearer ${DECOY}`,
	OPENAI_ORG_ID: `org-${DECOY}`,
	ANTHROPIC_AUTH_TOKEN: DECOY,
	ANTHROPIC_OAUTH_TOKEN: `sk-ant-oat-${DECOY}`,
	ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${DECOY}`,
	MODEL_API_KEY: DECOY,
};

type Provider = "openai" | "anthropic";

describe("Otto's model, as OTTO_MODEL selects it", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	const fakes = {} as Record<Provider, FakeModels>;
	let factory: FakeFactory;
	let port: number;
	/** The running host's config, secrets and state. */
	let hostDir: string;

	/** Otto on fresh storage with this OTTO_MODEL (undefined: not set at all), these secrets and these other vars. */
	const startHost = async (
		model: string | undefined,
		secrets: Record<string, string>,
		vars: Record<string, string> = {},
	) => {
		const dir = mkdtempSync(join(tmpdir(), "otto-e2e-model-"));
		dirs.push(dir);
		hostDir = dir;
		// The tests' config without its scripted model, nor the phone app, which these tests don't open.
		const config = JSON.parse(readFileSync(hostConfig, "utf8").replace(/^\s*\/\/.*$/gm, ""));
		config.main = join(hostConfig, "..", config.main);
		delete config.assets;
		delete config.vars.OTTO_MODEL;
		if (model !== undefined) config.vars.OTTO_MODEL = model;
		// Behind Access, the local bypass is off.
		if (vars.ACCESS_ISSUER !== undefined) delete config.vars.OTTO_LOCAL_DEV;
		Object.assign(config.vars, vars);
		writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
		// Secrets in an env file, as `.dev.vars` would hold them: wrangler doesn't print them.
		const settings = {
			...secrets,
			OTTO_OPENAI_API_URL: fakes.openai.url,
			OTTO_ANTHROPIC_API_URL: fakes.anthropic.url,
		};
		writeFileSync(
			join(dir, "secrets.env"),
			Object.entries(settings)
				.map(([name, value]) => `${name}="${value}"\n`)
				.join(""),
		);
		const host = start({
			name: `wrangler dev (${model ?? "no OTTO_MODEL"})`,
			args: [
				...[wranglerBin, "dev", "-c", join(dir, "wrangler.json"), "--ip", "127.0.0.1", "--port", String(port)],
				...["--inspector-port", String(await freePort()), "--persist-to", join(dir, "state")],
				...["--env-file", join(dir, "secrets.env"), "--show-interactive-dev-session=false"],
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
	};

	/** `otto say`, with its exit code and all it printed. */
	const say = async (line: string) => {
		const home = mkdtempSync(join(tmpdir(), "otto-"));
		dirs.push(home);
		const env = { ...process.env, OTTO_HOME: home, OTTO_URL: `ws://127.0.0.1:${port}/bridge` };
		return promisify(execFile)(process.execPath, [cli, "say", line], { cwd: root, env }).then(
			({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
			(error) => ({ code: error.code as number, output: `${error.stdout}${error.stderr}` }),
		);
	};

	/** `use` Otto's Conversation over a Chord link, as `otto tui` holds it. */
	const overChord = async <T>(use: (conversation: Reference<typeof Conversation>) => Promise<T>): Promise<T> => {
		const client = createHost<OttoPrincipal>({ onError: (error) => console.error("chord client", error) });
		await client.load([], BACKGROUND_CONTEXT);
		const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`);
		client.connect(webSocketLink(socket as never), { principal: { kind: "otto" } }, BACKGROUND_CONTEXT);
		const conversation = await client.get(Conversation, {}, BACKGROUND_CONTEXT);
		try {
			return await use(conversation);
		} finally {
			conversation.release();
			await client.close(BACKGROUND_CONTEXT);
		}
	};

	/** Say `line` over Chord, and collect the answer as it grows until it is `full`. Also returns the whole Conversation. */
	const stream = (line: string, full: string) =>
		overChord(async (conversation) => {
			const grown: string[] = [];
			const watch = await conversation.answer.watch(BACKGROUND_CONTEXT);
			watch.start(async (call) => {
				if (call.kind === "value" && call.value) grown.push(call.value);
			});
			await conversation.say({ text: line }, BACKGROUND_CONTEXT);
			const deadline = Date.now() + 30_000;
			while (!conversation.entries.value.some((entry) => entry.who === "otto" && entry.text === full)) {
				if (Date.now() > deadline) throw new Error(`no answer: ${JSON.stringify(conversation.entries.value)}`);
				await sleep(50);
			}
			await watch.stop();
			return { grown, conversation: JSON.stringify(conversation.entries.value) };
		});

	/** Say `line` over Chord and wait for it to go unanswered: the error, and the whole Conversation. */
	const failOverChord = (line: string) =>
		overChord(async (conversation) => {
			const error = await conversation.say({ text: line, waitForAnswer: true }, BACKGROUND_CONTEXT).then(
				() => {
					throw new Error(`${line} was answered`);
				},
				(error: Error) => error.message,
			);
			return { error, conversation: JSON.stringify(conversation.entries.value) };
		});

	/** The real `otto link`, in a temp project whose path it returns: the laptop Otto writes on. */
	const link = async () => {
		const [project, home] = ["otto-project-", "otto-"].map((prefix) => mkdtempSync(join(tmpdir(), prefix)));
		dirs.push(project as string, home as string);
		const env = {
			OTTO_HOME: home as string,
			OTTO_URL: `ws://127.0.0.1:${port}/bridge`,
			OTTO_FACTORY_URL: factory.url,
			OTTO_FACTORY_TOKEN: FACTORY_TOKEN,
		};
		const bridge = start({ name: "otto link", args: [cli, "link"], env, cwd: project as string });
		children.push(bridge);
		await bridge.until("linked to Otto");
		return project as string;
	};
	const debug = async () => (await fetch(`http://127.0.0.1:${port}/debug`)).json();

	const shown = () => children.map((child) => child.output()).join("\n");
	const expectNoSecret = (text: string) => {
		for (const secret of [OPENAI_KEY, ANTHROPIC_KEY, DECOY]) expect(text).not.toContain(secret);
	};

	beforeAll(async () => {
		fakes.openai = await startFakeOpenAI();
		fakes.anthropic = await startFakeAnthropic();
		factory = await startFakeFactory();
	});

	beforeEach(async () => {
		port = await freePort();
		for (const fake of Object.values(fakes)) {
			fake.requests.length = 0;
			fake.script();
		}
		onTestFailed(() => {
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
		});
	});

	afterEach(() => {
		for (const child of children.splice(0)) child.kill();
	});

	afterAll(async () => {
		for (const fake of Object.values(fakes)) await fake.stop();
		await factory?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	const openaiKey = { OPENAI_API_KEY: OPENAI_KEY };
	const anthropicKey = { ANTHROPIC_API_KEY: ANTHROPIC_KEY };
	const everything = { ...openaiKey, ...anthropicKey, ...DECOYS };
	it.each<[string, string | undefined, Record<string, string>, Provider, string]>([
		["only the OpenAI key", "openai/gpt-6.2-sol", openaiKey, "openai", "gpt-6.2-sol"],
		["only the Anthropic key", undefined, anthropicKey, "anthropic", "claude-sonnet-5-5"],
		["only the Anthropic key", "anthropic/claude-opus-5", anthropicKey, "anthropic", "claude-opus-5"],
		["both keys and others", "openai/gpt-6.2-sol", everything, "openai", "gpt-6.2-sol"],
		["both keys and others", "anthropic/claude-sonnet-5-5", everything, "anthropic", "claude-sonnet-5-5"],
	])(
		"with %s and OTTO_MODEL %s, streams a reply and completes a tool call",
		async (_, model, secrets, provider, id) => {
			await startHost(model, secrets);
			const fake = fakes[provider];

			const full = "Hello there, owner of this factory.";
			fake.script({ text: full });
			const { grown, conversation } = await stream("hello", full);
			const partials = grown.filter((answer) => answer !== full);
			expect(partials.length).toBeGreaterThanOrEqual(2);
			for (const partial of partials) expect(full.startsWith(partial)).toBe(true);

			fake.script(
				{ tool: "memory_remember", args: { topic: "t0", hook: "Release day", text: "Releases go out on Tuesday." } },
				{ text: (output) => `Done. The tool said: ${output}` },
			);
			const said = await say("remember when releases go out");
			expect(said.code).toBe(0);
			expect(said.output).toMatch(/Done\. The tool said: .*Remembered Fact f1 under Topic t0\./);
			// The tool really ran: the Fact is in Otto's Memory, read here without the model.
			expect((await say("/memory")).output).toContain("Release day");

			expect(fake.requests).toHaveLength(3);
			for (const { headers, body } of fake.requests) {
				if (provider === "openai") expect(headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
				else expect(headers).toMatchObject({ "x-api-key": ANTHROPIC_KEY });
				expect(body.model).toBe(id);
				expect(body.stream).toBe(true);
				expect(JSON.stringify(body)).toContain('"name":"memory_remember"');
				// Its own key is the only secret in the request, and only in that one header.
				const { [provider === "openai" ? "authorization" : "x-api-key"]: _credential, ...rest } = headers;
				expectNoSecret(JSON.stringify([rest, body]));
			}
			expect(fakes[provider === "openai" ? "anthropic" : "openai"].requests).toEqual([]);
			expectNoSecret(conversation + said.output + shown());
		},
	);

	it.each([
		["openai/gpt-6.2-sol", { ...anthropicKey, ...DECOYS }],
		["anthropic/claude-sonnet-5-5", { ...openaiKey, ...DECOYS }],
	])(
		"with OTTO_MODEL %s and every credential but its own, says which to set and asks no provider",
		async (model, secrets) => {
			await startHost(model, secrets);
			const secret = model.startsWith("openai/") ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
			const fix = `npx wrangler secret put ${secret} -c packages/host-cloudflare/wrangler.jsonc`;
			const said = await say("hello");
			expect(said.code).toBe(1);
			expect(said.output).toContain("Otto didn't answer: model_error: ");
			expect(said.output).toContain(`${secret} isn't set`);
			expect(said.output).toContain(fix);
			// The TUI and the phone, which say it over Chord, get the same reason.
			const { error } = await failOverChord("hello again");
			expect(error).toContain(fix);
			expect(fakes.openai.requests).toEqual([]);
			expect(fakes.anthropic.requests).toEqual([]);
			expectNoSecret(said.output + error + shown());
		},
	);

	it.each<[string, Provider, string]>([
		["openai/gpt-6.2-sol", "openai", OPENAI_KEY],
		["anthropic/claude-sonnet-5-5", "anthropic", ANTHROPIC_KEY],
	])("with OTTO_MODEL %s, shows the provider's error without the key it echoes", async (model, provider, key) => {
		await startHost(model, everything);
		const refused = { status: 401, error: `Incorrect API key provided: ${key}.` };
		fakes[provider].script(refused, refused);
		const said = await say("hello");
		expect(said.code).toBe(1);
		expect(said.output).toContain("Incorrect API key provided: [redacted].");
		const { error, conversation } = await failOverChord("hello again");
		expect(error).toContain("Incorrect API key provided: [redacted].");
		expect(fakes[provider].requests).toHaveLength(2);
		expectNoSecret(said.output + error + conversation + shown());
		// Nor in what the object stored: its SQLite files, as they are on disk.
		const state = join(hostDir, "state");
		const stored = readdirSync(state, { recursive: true, withFileTypes: true })
			.filter((file) => file.isFile())
			.map((file) => readFileSync(join(file.parentPath, file.name), "latin1"))
			.join("\n");
		expect(stored).toContain("Incorrect API key provided: [redacted].");
		expectNoSecret(stored);
	});

	const write = { tool: "write", args: { path: "made.txt", content: "by Otto", why: "The owner asked for made.txt." } };
	const agree = { text: '{"verdict": "agree", "reasoning": "It was asked for."}' };

	it.each<[string, string, Provider, string]>([
		["openai/gpt-6.2-sol", "asks OpenAI with OpenAI's key only", "openai", "gpt-6.2-sol"],
		["", "asks Otto's own provider, on another model", "anthropic", "claude-opus-5-5"],
	])("with OTTO_SECOND_OPINION_MODEL %j, %s, and then writes", async (setting, _, provider, id) => {
		await startHost("anthropic/claude-sonnet-5-5", everything, setting ? { OTTO_SECOND_OPINION_MODEL: setting } : {});
		const project = await link();
		if (provider === "openai") {
			fakes.anthropic.script(write, { text: "Written." });
			fakes.openai.script(agree);
		} else fakes.anthropic.script(write, agree, { text: "Written." });
		const { conversation } = await stream("make made.txt", "Written.");
		expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("by Otto");

		const all = [...fakes.anthropic.requests, ...fakes.openai.requests];
		expect(all).toHaveLength(3);
		const opinions = all.filter(({ body }) => body.model === id);
		expect(opinions).toHaveLength(1);
		expect(fakes[provider].requests).toContain(opinions[0]);
		expect(JSON.stringify(opinions[0]?.body)).toContain("The owner asked for made.txt.");
		for (const [name, header, key] of [
			["openai", "authorization", `Bearer ${OPENAI_KEY}`],
			["anthropic", "x-api-key", ANTHROPIC_KEY],
		] as const) {
			for (const { headers, body } of fakes[name].requests) {
				const { [header]: credential, ...rest } = headers;
				expect(credential).toBe(key);
				expectNoSecret(JSON.stringify([rest, body]));
			}
		}
		expect(await debug()).toMatchObject({
			secondOpinions: 1,
			lastVerdict: { kind: "agreed", reasoning: "It was asked for.", model: `${provider}/${id}` },
		});
		expectNoSecret(conversation + shown());
	});

	it("without the Second opinion's key, still answers, and sends a write to the owner saying which to set", async () => {
		await startHost(
			"anthropic/claude-sonnet-5-5",
			{ ...anthropicKey, ...DECOYS },
			{ OTTO_SECOND_OPINION_MODEL: "openai/gpt-6.2-sol" },
		);
		const project = await link();
		fakes.anthropic.script({ text: "Hello there." }, write);
		await stream("hello", "Hello there.");
		const needsYou = await overChord(async (conversation) => {
			await conversation.say({ text: "make made.txt" }, BACKGROUND_CONTEXT);
			const raised = () => conversation.entries.value.find(({ text }) => text.includes("Let Otto run write"))?.text;
			await vi.waitFor(() => expect(raised()).toBeDefined(), 30_000);
			return raised() ?? "";
		});
		expect(needsYou).toContain("OPENAI_API_KEY isn't set");
		expect(needsYou).toContain("npx wrangler secret put OPENAI_API_KEY -c packages/host-cloudflare/wrangler.jsonc");
		expect(existsSync(join(project, "made.txt"))).toBe(false);
		expect(fakes.anthropic.requests).toHaveLength(2);
		expect(fakes.openai.requests).toEqual([]);
		// Without a key no request was made.
		expect(await debug()).toMatchObject({
			secondOpinions: 0,
			lastVerdict: { kind: "unavailable", model: "openai/gpt-6.2-sol" },
		});
		expectNoSecret(needsYou + shown());
	});

	it.each([
		["openrouter/x", ['"openrouter/x"', "anthropic or openai", "openai/gpt-6.2-sol"]],
		["faux/faux-2", ['"faux/faux-2"', "anthropic or openai", "openai/gpt-6.2-sol"]],
		["openai/gpt-nope", ['"openai/gpt-nope"', "openai/gpt-6.2-sol"]],
		["sonnet", ['"sonnet"', "provider/model-id"]],
	])("refuses OTTO_MODEL %s at the Worker, and asks no provider", async (model, names) => {
		await startHost(model, everything);
		for (const path of ["/bridge", "/chord"]) {
			const response = await fetch(`http://127.0.0.1:${port}${path}`);
			const body = await response.text();
			expect(response.status).toBe(500);
			expect(body).toMatch(/^OTTO_MODEL: /);
			for (const name of names) expect(body).toContain(name);
			expectNoSecret(body);
		}
		expect((await say("hello")).code).not.toBe(0);
		expect(fakes.openai.requests).toEqual([]);
		expect(fakes.anthropic.requests).toEqual([]);
		expectNoSecret(shown());
	});

	const SECOND = "OTTO_SECOND_OPINION_MODEL";
	it.each([
		["OTTO_MODEL", "openrouter/x", ['"openrouter/x"', "anthropic or openai", "openai/gpt-6.2-sol"]],
		["OTTO_MODEL", "openai/gpt-nope", ['"openai/gpt-nope"', "openai/gpt-6.2-sol"]],
		["OTTO_MODEL", `openai/${ANTHROPIC_KEY}`, ['"openai/[redacted]"', "openai/gpt-6.2-sol"]],
		[SECOND, "anthropic/claude-sonnet-5-5", ["must differ from Otto's own", '"anthropic/claude-sonnet-5-5"']],
		[SECOND, "opus", ['"opus"', "provider/model-id"]],
		[SECOND, "openrouter/x", ['"openrouter/x"', "anthropic or openai"]],
		[SECOND, `openai/${OPENAI_KEY}`, ['"openai/[redacted]"', "openai/gpt-6.2-astra"]],
	])("behind Access, tells the logged-in owner who opens Otto why %s %s is refused", async (setting, value, names) => {
		const audience = "otto-model-aud";
		const access = await startFakeAccess({ audience, target: port });
		try {
			await startHost(setting === SECOND ? "anthropic/claude-sonnet-5-5" : value, everything, {
				...(setting === SECOND ? { [SECOND]: value } : {}),
				ACCESS_ISSUER: access.issuer,
				ACCESS_AUD: audience,
				OTTO_OWNER_EMAIL: "owner@example.com",
				OTTO_BRIDGE_CLIENT_ID: "otto-bridge.access",
			});
			const open = (path: string, headers: Record<string, string> = {}) =>
				fetch(`http://127.0.0.1:${access.port}${path}`, { headers, redirect: "manual" });
			// Not logged in: Access's login page; and past Access, the Worker says nothing of the setting.
			expect((await open("/")).status).toBe(302);
			const direct = await fetch(`http://127.0.0.1:${port}/`);
			expect(direct.status).toBe(401);
			expect(await direct.text()).not.toContain(setting);

			// The owner opens Otto's address, as a browser does: a GET with no Origin.
			access.login = { email: "owner@example.com", type: "app", sub: "owner" };
			const page = await open("/");
			const body = await page.text();
			expect(page.status).toBe(500);
			expect(page.headers.get("content-type")).toContain("text/plain");
			expect(body.startsWith(`${setting}: `)).toBe(true);
			for (const name of names) expect(body).toContain(name);
			expectNoSecret(body);
			// The link's own check stands: without Otto's Origin the owner is refused there.
			expect((await open("/chord")).status).toBe(403);

			// The page is the owner's: the bridge's token doesn't open it.
			access.serviceToken("otto-bridge.access", "bridge-secret");
			const bridge = await open("/", {
				"CF-Access-Client-Id": "otto-bridge.access",
				"CF-Access-Client-Secret": "bridge-secret",
			});
			expect(bridge.status).toBe(403);
			expect(await bridge.text()).not.toContain(setting);
			expect(fakes.openai.requests).toEqual([]);
			expect(fakes.anthropic.requests).toEqual([]);
		} finally {
			await access.close();
		}
	});
});

// What a model says of Otto's GitHub credentials, as the Harness gets it and stores it: also a reply still streaming, one
// that is stopped midway, and one cut off.
import { generateKeyPairSync } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type Models,
	parseToolCallArguments,
	type ToolCall,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { githubClient } from "../src/github.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { scrubbedModels } from "../src/scrubbed-models.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
	type: "pkcs1",
	format: "pem",
}) as string;
const PAT = "github_pat_11AAAAAAA0secretSECRETsecret_0123456789abcdefXYZ";
const github = githubClient({
	token: PAT,
	app: { appId: "1", installationId: "2", privateKey: PEM, repos: "geut/otto" },
	fetch: () => Promise.reject(new Error("no request")),
});
/** What no stored text may hold: enough of a secret to matter. */
const PARTS = [PAT.slice(0, 16), ...PEM.split("\n").flatMap((line) => (line.length === 64 ? [line.slice(0, 16)] : []))];
const expectClean = (value: unknown) => {
	const text = JSON.stringify(value);
	for (const part of PARTS) expect(text).not.toContain(part);
};

/** Every Conversation's stored entries, as JSON. */
async function storedEntries(storage: MemoryStorage) {
	const { items } = await storage.scanConversations({}, 100, undefined, BACKGROUND_CONTEXT);
	const pages = await Promise.all(
		items.map(({ id }) => storage.scanEntries({ conversationId: id }, 100, undefined, BACKGROUND_CONTEXT)),
	);
	return JSON.stringify(pages.map((page) => page.items));
}

afterEach(() => void vi.useRealTimers());

/** Streams `text`, as words or as a tool call's arguments, a few characters at a time, then ends with `stopReason`. */
async function streamed(kind: "text" | "toolCall", text: string, stopReason: "stop" | "length" | "error" = "stop") {
	vi.useFakeTimers();
	const source = createAssistantMessageEventStream();
	const base = fauxAssistantMessage("", { stopReason, ...(stopReason === "error" ? { errorMessage: text } : {}) });
	const partial: AssistantMessage = { ...base, content: [kind === "text" ? fauxText("") : fauxToolCall("t", {})] };
	const models = scrubbedModels({ streamSimple: () => source } as unknown as Models, github);
	const out = models.streamSimple({} as never, { messages: [] });
	const events: AssistantMessageEvent[] = [];
	const read = (async () => {
		// Copied as it comes: the Harness stores it so.
		for await (const event of out) events.push(structuredClone(event));
	})();
	source.push({ type: kind === "text" ? "text_start" : "toolcall_start", contentIndex: 0, partial });
	const raw = kind === "text" ? text : JSON.stringify({ body: text });
	for (let at = 0; at < raw.length; at += 5) {
		const delta = raw.slice(at, at + 5);
		const [part] = partial.content;
		if (part?.type === "text") part.text += delta;
		if (part?.type === "toolCall") part.arguments = { body: text.slice(0, Math.max(0, at + 5 - '{"body":"'.length)) };
		source.push({ type: kind === "text" ? "text_delta" : "toolcall_delta", contentIndex: 0, delta, partial });
		await vi.advanceTimersByTimeAsync(60);
	}
	source.push(
		stopReason === "error"
			? { type: "error", reason: stopReason, error: partial }
			: { type: "done", reason: stopReason, message: partial },
	);
	await read;
	return { events, final: await out.result() };
}

it.each(["text", "toolCall"] as const)("holds a secret back from every streamed piece of a %s", async (kind) => {
	for (const secret of [PAT, PEM]) {
		const { events, final } = await streamed(kind, `Here it is: ${secret} and then some more words.`);
		expect(events.length).toBeGreaterThan(5);
		expectClean(events);
		// The pieces as a reader puts them together, too: a secret isn't split over them.
		expectClean(events.map((event) => ("delta" in event ? event.delta : "")).join(""));
		const [part] = final.content;
		const said = part?.type === "text" ? part.text : part?.type === "toolCall" ? part.arguments.body : "";
		expect(said).toMatch(/^Here it is: .*\[redacted\].* and then some more words\.$/s);
	}
});

it("passes on text with no secret as it was streamed", async () => {
	const text = "A plain answer, with github_pat_ in it, and an end.";
	const { events, final } = await streamed("text", text);
	expect(events.map((event) => ("delta" in event ? event.delta : "")).join("")).toBe(text);
	expect(events.some((event) => event.type === "text_end")).toBe(false);
	expect(final.content).toEqual([fauxText(text)]);
});

it.each(["length", "error"] as const)(
	"leaves the start of a secret out of a reply that ends with %s",
	async (reason) => {
		const { events, final } = await streamed("text", `Here it is: ${PAT.slice(0, 40)}`, reason);
		expectClean([events, final.content]);
	},
);

it("takes a secret out of a provider's error", async () => {
	const { final } = await streamed("text", `Bad key ${PAT}`, "error");
	expect(final.errorMessage).toBe("Bad key [redacted]");
});

it("keeps a secret out of what stays of a reply stopped midway", async () => {
	const storage = new MemoryStorage();
	const otto = await Otto.open({
		storage,
		models: echoModels({
			tokensPerSecond: 40,
			toolCalls: [{ line: /^leak$/, tool: "github_issue", args: {}, preamble: `Here it is: ${PAT}${PAT}${PAT}` }],
		}),
		model: ECHO_MODEL,
		wakeHost: async () => {},
		github,
	});
	try {
		const said = otto.say({ sayId: toSayId("s1"), text: "leak" });
		// Some 15 tokens a PAT: midway through the second.
		await new Promise((resolve) => setTimeout(resolve, 700));
		await otto.stop();
		await said;
		const entries = await storedEntries(storage);
		expect(entries).toContain('"aborted"');
		expect(entries).toContain("Here it is: ");
		expectClean(entries);
	} finally {
		await otto.close();
	}
});

/** `echoModels`, but the first reply is a call of `github_issue` with `raw` as its arguments' text, as a provider gives it. */
const malformedCall = (raw: string, ends: boolean) =>
	callsFirst([{ ...fauxToolCall("github_issue", {}), ...parseToolCallArguments(raw) }], ends, raw);

/** `echoModels`, but the first reply is `calls`, streamed; without `ends` it goes on until it is stopped. */
function callsFirst(calls: ToolCall[], ends: boolean, raw = "{}"): Models {
	const models = echoModels();
	let asked = false;
	const streamSimple: Models["streamSimple"] = (...args) => {
		if (asked) return models.streamSimple(...args);
		asked = true;
		const source = createAssistantMessageEventStream();
		const message = fauxAssistantMessage(calls, { stopReason: "toolUse" });
		for (const [contentIndex, toolCall] of calls.entries()) {
			source.push({ type: "toolcall_start", contentIndex, partial: message });
			source.push({ type: "toolcall_delta", contentIndex, delta: raw, partial: message });
			source.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
		}
		// Time for the Harness to store the streamed call before the reply ends.
		if (ends) setTimeout(() => source.push({ type: "done", reason: "toolUse", message }), 300);
		else args[2]?.signal?.addEventListener("abort", () => source.end({ ...message, stopReason: "aborted" }));
		return source;
	};
	return new Proxy(models, {
		get: (target, key) => (key === "streamSimple" ? streamSimple : Reflect.get(target, key)),
	});
}

const openWith = (storage: MemoryStorage, models: Models) =>
	Otto.open({ storage, models, model: ECHO_MODEL, wakeHost: async () => {}, github });

it.each([
	["a token", `{"ref": ${PAT}}`, true],
	["the App's key", `{"ref": "${PEM}" oops}`, true],
	// What may be a token to come is held back, so a Stop before the reply ends leaves nothing.
	["the start of a token", `{"ref": "${PAT.slice(0, 40)}`, false],
])("keeps %s in a malformed tool call out of the stored Conversation", async (_name, raw, streams) => {
	expect(parseToolCallArguments(raw).argumentsError).toContain(raw);
	const finished = new MemoryStorage();
	const otto = await openWith(finished, malformedCall(raw, true));
	try {
		await otto.say({ sayId: toSayId("s1"), text: "look" });
		await vi.waitFor(async () => expect(await storedEntries(finished)).toContain("toolResult"), 5000);
		const entries = await storedEntries(finished);
		expect(entries).toContain("Their text is left out");
		expect(entries).not.toContain("Received arguments");
		expectClean(entries);
	} finally {
		await otto.close();
	}

	const stopped = new MemoryStorage();
	const other = await openWith(stopped, malformedCall(raw, false));
	try {
		const said = other.say({ sayId: toSayId("s1"), text: "look" });
		await new Promise((resolve) => setTimeout(resolve, 400));
		await other.stop();
		await said;
		const entries = await storedEntries(stopped);
		expect(entries.includes('"aborted"')).toBe(streams);
		expect(entries).not.toContain("Received arguments");
		expectClean(entries);
	} finally {
		await other.close();
	}
});

it("keeps what was wrong with a malformed tool call that holds no secret", async () => {
	const storage = new MemoryStorage();
	const otto = await openWith(storage, malformedCall('{"ref": oops}', true));
	try {
		await otto.say({ sayId: toSayId("s1"), text: "look" });
		await vi.waitFor(async () => expect(await storedEntries(storage)).toContain("toolResult"), 5000);
		expect(await storedEntries(storage)).toContain("Received arguments");
	} finally {
		await otto.close();
	}
});

describe("a tool call whose name and ID hold a secret", () => {
	const named = (name: string, id: string): ToolCall => ({
		...fauxToolCall(name, {}, { id }),
		namespace: PAT,
		thoughtSignature: PAT,
	});
	const CALLS = [named(PAT, `${PAT}-1`), named(`get_${PAT.slice(0, 40)}`, `${PAT}-2`), named("no_such_tool", "call_3")];

	it("is stored without it, and each result still names its call", async () => {
		const storage = new MemoryStorage();
		const otto = await openWith(storage, callsFirst(CALLS, true));
		try {
			await otto.say({ sayId: toSayId("s1"), text: "look" });
			await vi.waitFor(async () => expect(await storedEntries(storage)).toContain("toolResult"), 5000);
			const entries = await storedEntries(storage);
			expectClean(entries);
			const messages: Array<{ role: string; toolCallId?: string; toolName?: string; content: ToolCall[] }> = [];
			JSON.parse(entries, (_key, value) => {
				if (value?.role === "assistant" || value?.role === "toolResult") messages.push(value);
				return value;
			});
			const calls = messages.find(({ content }) => content[0]?.type === "toolCall")?.content ?? [];
			expect(calls.map(({ name }) => name)).toEqual(["redacted_tool", "redacted_tool", "no_such_tool"]);
			expect(calls[2]?.id).toBe("call_3");
			const ids = calls.map(({ id }) => id);
			expect(new Set(ids).size).toBe(3);
			// What a provider takes back as an ID.
			for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
			const results = messages.filter(({ role }) => role === "toolResult");
			expect(new Set(results.map(({ toolCallId }) => toolCallId))).toEqual(new Set(ids));
		} finally {
			await otto.close();
		}
	});

	it("is stored without it when the reply is stopped midway", async () => {
		const storage = new MemoryStorage();
		const otto = await openWith(storage, callsFirst(CALLS, false));
		try {
			const said = otto.say({ sayId: toSayId("s1"), text: "look" });
			await new Promise((resolve) => setTimeout(resolve, 400));
			await otto.stop();
			await said;
			const entries = await storedEntries(storage);
			expect(entries).toContain('"aborted"');
			expect(entries).toContain("redacted_tool");
			expectClean(entries);
		} finally {
			await otto.close();
		}
	});

	it("has one ID in every streamed piece and at the end", async () => {
		const out = scrubbedModels(callsFirst(CALLS, true), github).streamSimple({} as never, { messages: [] });
		const events: AssistantMessageEvent[] = [];
		for await (const event of out) events.push(structuredClone(event));
		expectClean(events);
		const idsOf = ({ content }: AssistantMessage) => content.map((part) => (part.type === "toolCall" ? part.id : ""));
		const partials = events.flatMap((event) => ("partial" in event ? [idsOf(event.partial)] : []));
		expect(partials.length).toBeGreaterThan(0);
		const final = idsOf(await out.result());
		for (const ids of partials) expect(ids).toEqual(final);
	});
});

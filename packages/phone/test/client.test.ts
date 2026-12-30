import { readFileSync } from "node:fs";
import { type Link, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { type ModelRef, Otto } from "@otto/core";
import { readNeedsYouAnswered } from "@otto/core/conversation";
import { toSayId } from "@otto/core/protocol";
import { BLIND_MODEL, ECHO_MODEL, echoModels, imageMarker, testSubscriber } from "@otto/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { AnswerFailure, chordUrl, PhoneLink, type PhoneState, SaveFailure, SayFailure } from "../src/client.ts";
import type { Session } from "../src/session.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** Otto serving its Conversation, and the phone's client linked to it as the owner. */
async function linked(
	options: Parameters<typeof echoModels>[0] = {},
	model: ModelRef = ECHO_MODEL,
	saveTimeoutMs = 5_000,
) {
	const otto = await Otto.open({
		storage: new MemoryStorage(),
		models: echoModels(options),
		model,
		images: await createNodePiImages({ worker: false }),
		wakeHost: async () => {},
	});
	cleanup.push(() => otto.close());
	const server = await otto.serveConversation({ onError: () => {} });
	cleanup.push(() => server.close(context));
	const states: PhoneState[] = [];
	let near: Link | undefined;
	let dials = 0;
	/** The far ends Otto accepted, open or closed. */
	const fars: Array<{ closed: boolean }> = [];
	/** Each dial, unless set: Otto's end refuses the link (as an object that can't be reached). */
	let reachable = true;
	const clock = { now: 1_000 };
	/** While on, what Otto sends never reaches the phone. */
	const deaf = { on: false };
	/** What a session check answers, and how many were asked. */
	const access = { session: "valid" as Session | "stalled", checks: 0 };
	/** A phone for this Otto, as the owner; linked unless `link` is false. */
	const open = async (onChange: (state: PhoneState) => void = () => {}, link = true) => {
		const phone = new PhoneLink({
			dial: () => {
				dials += 1;
				const [client, far] = memoryLinkPair();
				const seen = { closed: false };
				fars.push(seen);
				if (!reachable) {
					far.close();
					seen.closed = true;
				} else {
					server.accept(
						{
							send: (message) => far.send(message),
							onMessage: (listener) => far.onMessage(listener),
							close: () => far.close(),
							onClose: (listener) =>
								far.onClose(() => {
									seen.closed = true;
									listener();
								}),
						},
						{ principal: { kind: "owner" } },
						context,
					);
				}
				near = client;
				return {
					send: (message) => client.send(message),
					onMessage: (listener) => client.onMessage((message) => (deaf.on ? undefined : listener(message))),
					close: () => client.close(),
					onClose: (listener) => client.onClose(listener),
				};
			},
			onChange,
			session: () => {
				access.checks += 1;
				// A request that never answers (the network gone mid-check).
				if (access.session === "stalled") return new Promise<Session>(() => {});
				return Promise.resolve(access.session);
			},
			sessionTimeoutMs: 50,
			saveTimeoutMs,
			retryMinMs: 20,
			retryMaxMs: 100,
			now: () => clock.now,
		});
		cleanup.push(() => phone.close());
		if (link) phone.link();
		await phone.start();
		if (link) await until(() => phone.state.reach === "up");
		return phone;
	};
	const phone = await open((state) => states.push(state));
	return {
		otto,
		phone,
		states,
		drop: () => near?.close(),
		open,
		dials: () => dials,
		clock,
		deaf,
		fars,
		access,
		unreachable: (value: boolean) => {
			reachable = !value;
		},
	};
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const texts = (state: PhoneState) => state.entries.map((line) => `${line.who}: ${line.text}`);

describe("the phone's link to Otto", () => {
	it("shows lines said elsewhere (`otto say`, the TUI) as they come", async () => {
		const { otto, phone } = await linked();
		await otto.say({ sayId: toSayId("s1"), text: "from the desk" });
		await until(() => phone.state.entries.length === 2);
		expect(texts(phone.state)).toEqual(["owner: from the desk", 'otto: heard "from the desk" (line 1)']);
	});

	it("follows the open Needs you items, so a deep link knows whether its Needs you is still open", async () => {
		const { otto, phone } = await linked({
			toolCalls: [
				{
					line: /^unsure/,
					tool: "ask_owner",
					args: { decision: "Merge PR 7?", options: ["Merge", "Wait"], reasoning: "Green." },
				},
			],
		});
		await until(() => phone.state.needsYou !== undefined);
		expect(phone.state.needsYou).toEqual([]);
		await otto.say({ sayId: toSayId("s1"), text: "unsure PR 7" });
		const [item] = await otto.needsYou();
		await until(() => phone.state.needsYou?.length === 1);
		expect(phone.state.needsYou).toEqual([
			{
				id: item?.id,
				decision: "Merge PR 7?",
				options: ["Merge", "Wait"],
				reasoning: "Green.",
				askedAt: item?.askedAt,
			},
		]);
		await otto.answer(item?.id ?? "", "1");
		await until(() => phone.state.needsYou?.length === 0);
	});

	it("says a line to Otto, resolving once Otto answered it", async () => {
		const { phone } = await linked();
		await phone.say("from the phone");
		await until(() => phone.state.entries.length === 2);
		expect(texts(phone.state)).toEqual(["owner: from the phone", 'otto: heard "from the phone" (line 1)']);
	});

	it("shows a /memory line from the phone and one from `otto say`, each with Otto's reply, without the model", async () => {
		const calls = { count: 0 };
		const { otto, phone } = await linked({ calls });
		await phone.say("/memory");
		await otto.say({ sayId: toSayId("m1"), text: "/memory t9" });
		await until(() => phone.state.entries.length === 4);
		const lines = texts(phone.state);
		expect(lines[0]).toBe("owner: /memory");
		expect(lines[1]).toMatch(/^otto: Otto's Memory, root Topic t0: 0 of 12 entries/);
		expect(lines[2]).toBe("owner: /memory t9");
		expect(lines[3]).toMatch(/^otto: There is no Topic t9\. Usage: \/memory /);
		expect(calls.count).toBe(0);
	});

	it("shows Otto's answer as it streams", async () => {
		const { phone, states } = await linked({ tokensPerSecond: 40 });
		await phone.say("stream this please");
		await until(() => phone.state.entries.length === 2);
		const partial = states.filter((state) => state.answering && state.answer !== "").map((state) => state.answer);
		expect(partial.length).toBeGreaterThan(1);
		expect('heard "stream this please" (line 1)'.startsWith(partial[0] ?? "x")).toBe(true);
		expect(phone.state.answering).toBe(false);
	});

	it("rejects an admitted say that Otto doesn't answer, with the link still up", async () => {
		const { phone } = await linked({ failLines: true });
		const failed = phone.say("fail this one").then(
			() => undefined,
			(error: { outcome?: string; message: string }) => error,
		);
		expect(await failed).toMatchObject({
			outcome: "unanswered",
			message: "Otto did not answer: model_error: scripted failure",
		});
		// Otto took it: the line is in the Conversation, with no answer after it, and the link never dropped.
		expect(texts(phone.state)).toEqual(["owner: fail this one"]);
		expect(phone.state.reach).toBe("up");
		// The next line is answered as usual.
		await phone.say("and this one");
		await until(() => phone.state.entries.length === 3);
		expect(texts(phone.state)[2]).toMatch(/^otto: heard "and this one"/);
	});

	it("fails a say as not sent once the link dropped: it never leaves the phone", async () => {
		const { phone, drop } = await linked();
		drop();
		phone.unlink();
		await until(() => phone.state.reach === "down");
		await expect(phone.say("lost")).rejects.toMatchObject({ outcome: "not_sent", message: "Otto can't be reached" });
	});

	it("leaves a say unconfirmed, not unsent, when the link drops after Otto took it but before it is in the Conversation", async () => {
		// Otto answers a slow line for 1 s; a line said meanwhile is admitted and queued, out of `entries` until then.
		const { otto, phone, drop, open } = await linked({ slowMs: 1_000 });
		const busy = otto.say({ sayId: toSayId("busy"), text: "slow, keep Otto busy" });
		await until(() => phone.state.answering);
		const queued = phone.say("queued behind it").then(
			() => undefined,
			(error: unknown) => error,
		);
		// Admitted (the say's first step) before the drop: give the call time to reach Otto.
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(texts(phone.state)).not.toContain("owner: queued behind it");
		drop();
		expect(await queued).toMatchObject({ outcome: "unconfirmed" });
		expect(await queued).toBeInstanceOf(SayFailure);
		// Otto had it: it answers the line after the slow one, so sending it again would have said it twice.
		await busy;
		const again = await open();
		await until(() => texts(again.state).some((line) => line.startsWith('otto: heard "queued behind it"')));
		expect(texts(again.state).filter((line) => line === "owner: queued behind it")).toHaveLength(1);
	});
});

describe("an image said from the phone", () => {
	const bytes = new Uint8Array(readFileSync(new URL("../../core/test/fixtures/screenshot.png", import.meta.url)));
	const shot = (note = "") => ({ bytes, type: "image/png" as const, note, requestId: crypto.randomUUID() });

	it("reaches Otto's model alone or with its note, and is listed on its line", async () => {
		const { phone } = await linked();
		const alone = shot();
		expect(await phone.sayImage(alone)).toEqual({ result: "said" });
		await until(() => phone.state.entries.length === 2);
		expect(await phone.sayImage(shot("what is this?"))).toEqual({ result: "said" });
		await until(() => phone.state.entries.length === 4 && phone.state.images.length === 2);
		const saw = `otto: saw image/png 320x200 #${await imageMarker(bytes)}`;
		expect(texts(phone.state)).toEqual([
			"owner: ",
			`${saw}, with no note (line 1)`,
			"owner: what is this?",
			`${saw}, with "what is this?" (line 2)`,
		]);
		const [first, , second] = phone.state.entries;
		expect(phone.state.images.map(({ line }) => line)).toEqual([first?.id, second?.id]);
		expect(phone.state.images[0]?.requestId).toBe(alone.requestId);
	});

	it("is read back by its line, and only while Otto can be reached", async () => {
		const { phone } = await linked();
		await phone.sayImage(shot("look"));
		await until(() => phone.state.images.length === 1 && phone.state.entries.length === 2);
		const [own, answer] = phone.state.entries;
		const read = await phone.readImage(own?.id ?? "");
		expect(read).toMatchObject({ result: "image", type: "image/png" });
		expect(read.result === "image" && Buffer.from(read.image).equals(bytes)).toBe(true);
		expect(await phone.readImage(answer?.id ?? "")).toEqual({ result: "not_found" });
		phone.unlink();
		await until(() => phone.state.reach === "down");
		await expect(phone.readImage(own?.id ?? "")).rejects.toThrow("Otto can't be reached");
	});

	it("resolves to why Otto doesn't take it", async () => {
		const { phone } = await linked();
		expect(await phone.sayImage({ ...shot(), bytes: bytes.subarray(0, 60) })).toMatchObject({ result: "unreadable" });
		const blind = await linked({}, BLIND_MODEL);
		expect(await blind.phone.sayImage(shot())).toMatchObject({ result: "model_cannot_see", model: "faux/blind" });
		expect(blind.phone.state.entries).toEqual([]);
	});

	it("isn't sent when Otto can't be reached", async () => {
		const { phone } = await linked();
		phone.unlink();
		await until(() => phone.state.reach === "down");
		await expect(phone.sayImage(shot())).rejects.toMatchObject({ outcome: "not_sent" });
	});

	it("is unconfirmed when the link drops before Otto's word; sent again, it is said once", async () => {
		const { otto, phone, drop, deaf } = await linked();
		const image = shot("once");
		deaf.on = true;
		const failed = phone.sayImage(image).catch((error: unknown) => error);
		// Time for Otto to take it.
		await new Promise((resolve) => setTimeout(resolve, 500));
		drop();
		deaf.on = false;
		expect(await failed).toBeInstanceOf(SayFailure);
		expect(await failed).toMatchObject({ outcome: "unconfirmed" });
		await until(() => phone.state.reach === "up" && phone.state.entries.length === 2);
		expect(await phone.sayImage(image)).toEqual({ result: "said" });
		await otto.say({ sayId: toSayId("after"), text: "after" });
		await until(() => phone.state.entries.length === 4);
		expect(texts(phone.state).filter((line) => line === "owner: once")).toHaveLength(1);
	});
});

describe("the owner's answer to a Needs you from the phone", () => {
	const ASK = {
		toolCalls: [
			{
				line: /^unsure/,
				tool: "ask_owner",
				args: (line: string) => ({ decision: `${line}?`, options: ["Merge", "Wait"], reasoning: "Green." }),
			},
		],
	};
	const raised = async (session: Awaited<ReturnType<typeof linked>>, line: string) => {
		const before = session.phone.state.needsYou?.length ?? 0;
		await session.otto.say({ sayId: toSayId(line.replaceAll(" ", "-")), text: line });
		await until(() => session.phone.state.needsYou?.length === before + 1);
		return session.phone.state.needsYou?.at(-1)?.id ?? "";
	};

	it("answers that Needs you only, resolving to what Otto recorded", async () => {
		const session = await linked(ASK);
		const { phone } = session;
		const one = await raised(session, "unsure PR 1");
		const two = await raised(session, "unsure PR 2");
		expect(await phone.answer(one, "2")).toEqual({ result: "answered", option: 2, text: "Wait" });
		await until(() => phone.state.needsYou?.length === 1);
		expect(phone.state.needsYou?.[0]?.id).toBe(two);
		expect(await phone.answer(one, "1")).toEqual({ result: "already_answered" });
		expect(await phone.answer(two, "9")).toEqual({ result: "invalid" });
		expect(await phone.answer(two, "ask me on Monday")).toEqual({ result: "answered", text: "ask me on Monday" });
		// Otto's reply in the Conversation says the same, as the page reads it after a reload.
		const replies = () => phone.state.entries.flatMap(({ text }) => readNeedsYouAnswered(text) ?? []);
		await until(() => replies().length === 2);
		expect(replies()).toEqual([
			{ id: one, answer: { option: 2, text: "Wait" } },
			{ id: two, answer: { text: "ask me on Monday" } },
		]);
	});

	it("doesn't know an answer was taken when the link drops first; sent again, it gets the first outcome, once", async () => {
		const session = await linked(ASK);
		const { otto, phone, drop, deaf } = session;
		const id = await raised(session, "unsure PR 3");
		deaf.on = true;
		const failed = phone.answer(id, "1").catch((error: unknown) => error);
		const deadline = Date.now() + 5_000;
		while ((await otto.needsYou()).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		drop();
		deaf.on = false;
		expect(await failed).toBeInstanceOf(AnswerFailure);
		expect(await failed).toMatchObject({ outcome: "unconfirmed" });
		await until(() => phone.state.reach === "up");
		// Otto recorded it: under another request ID this would be `already_answered`.
		expect(await phone.answer(id, "1")).toEqual({ result: "answered", option: 1, text: "Merge" });
		expect(await phone.answer(id, "1")).toEqual({ result: "already_answered" });
		await until(() => texts(phone.state).some((line) => line.startsWith(`otto: Answered Needs you ${id}`)));
		expect(texts(phone.state).filter((line) => line.startsWith(`otto: Answered Needs you ${id}`))).toHaveLength(1);
	});

	it("may be a dismissal, which closes that one on every phone and says how each one was closed", async () => {
		const session = await linked(ASK);
		const { phone } = session;
		const other = await session.open();
		const one = await raised(session, "unsure PR 5");
		const two = await raised(session, "unsure PR 6");
		await until(() => other.state.needsYou?.length === 2);
		expect(await phone.dismiss([one], "r1")).toEqual([{ needsYou: one, result: "dismissed" }]);
		for (const each of [phone, other]) await until(() => each.state.needsYou?.length === 1);
		expect(other.state.needsYou?.[0]?.id).toBe(two);
		await phone.answer(two, "2");
		expect(await other.dismiss([two], "r2")).toEqual([
			{ needsYou: two, result: "already_answered", answer: { option: 2, text: "Wait" } },
		]);
		expect(await other.needsYouStatus([one, two, "ffff0000"])).toEqual([
			{ needsYou: one, status: "dismissed" },
			{ needsYou: two, status: "answered", answer: { option: 2, text: "Wait" } },
			{ needsYou: "ffff0000", status: "not_found" },
		]);
	});

	it("doesn't know a dismissal was taken when the link drops first; the same request again gets the first result", async () => {
		const session = await linked(ASK);
		const { otto, phone, drop, deaf } = session;
		const id = await raised(session, "unsure PR 7");
		deaf.on = true;
		const failed = phone.dismiss([id], "r1").catch((error: unknown) => error);
		const deadline = Date.now() + 5_000;
		while ((await otto.needsYou()).length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		drop();
		deaf.on = false;
		expect(await failed).toMatchObject({ name: "AnswerFailure", outcome: "unconfirmed" });
		await until(() => phone.state.reach === "up");
		expect(await phone.dismiss([id], "r1")).toEqual([{ needsYou: id, result: "dismissed" }]);
		await until(() => texts(phone.state).some((line) => line.startsWith(`otto: Dismissed Needs you ${id}`)));
		expect(texts(phone.state).filter((line) => line.includes("Dismissed Needs you"))).toHaveLength(1);
	});

	it("isn't sent when Otto can't be reached", async () => {
		const session = await linked(ASK);
		const id = await raised(session, "unsure PR 4");
		session.phone.unlink();
		await until(() => session.phone.state.reach === "down");
		await expect(session.phone.answer(id, "1")).rejects.toMatchObject({ outcome: "not_sent" });
		await expect(session.phone.dismiss([id], "r1")).rejects.toMatchObject({ outcome: "not_sent" });
		await expect(session.phone.needsYouStatus([id])).rejects.toThrow("Otto can't be reached");
		expect(await session.otto.needsYou()).toHaveLength(1);
	});
});

describe("the phone's link while in the foreground", () => {
	it("doesn't dial until asked to link, then shows the whole Conversation, lines said meanwhile included", async () => {
		const { otto, open, dials } = await linked();
		const before = dials();
		const phone = await open(() => {}, false);
		await otto.say({ sayId: toSayId("bg"), text: "said while in the background" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(dials()).toBe(before);
		expect(phone.linked).toBe(false);
		phone.link();
		await until(() => phone.state.reach === "up" && phone.state.entries.length === 2);
		expect(texts(phone.state)).toEqual([
			"owner: said while in the background",
			'otto: heard "said while in the background" (line 1)',
		]);
	});

	it("closes its link on unlink, so Otto's end sees the close, and dials no more until linked again", async () => {
		const { otto, phone, fars, dials } = await linked();
		phone.unlink();
		await until(() => fars.every((far) => far.closed));
		expect(phone.linked).toBe(false);
		await until(() => phone.state.reach === "down");
		const after = dials();
		await otto.say({ sayId: toSayId("away"), text: "while away" });
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(dials()).toBe(after);
		phone.link();
		await until(() => phone.state.reach === "up");
		await until(() => texts(phone.state).includes("owner: while away"));
		expect(dials()).toBe(after + 1);
	});

	it("links again on its own after a drop, and the Conversation continues", async () => {
		const { phone, drop, dials } = await linked();
		const before = dials();
		drop();
		await until(() => phone.state.reach === "down");
		await until(() => phone.state.reach === "up");
		expect(dials()).toBe(before + 1);
		await phone.say("after the drop");
		await until(() => texts(phone.state).includes('otto: heard "after the drop" (line 1)'));
	});

	it("keeps dialing while Otto can't be reached, saying since when, and stops once unlinked", async () => {
		const { phone, drop, dials, unreachable, clock } = await linked();
		unreachable(true);
		clock.now = 2_000;
		const before = dials();
		drop();
		await until(() => phone.state.reach === "down");
		expect(phone.state.since).toBe(2_000);
		clock.now = 9_000;
		await until(() => dials() >= before + 3);
		// Still down since the drop: a failed redial doesn't move it.
		expect(phone.state).toMatchObject({ reach: "down", since: 2_000 });
		await expect(phone.say("lost")).rejects.toMatchObject({ outcome: "not_sent" });
		phone.unlink();
		const stopped = dials();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(dials()).toBe(stopped);
		unreachable(false);
		phone.link();
		await until(() => phone.state.reach === "up");
		expect(phone.state.since).toBe(9_000);
	});

	it("keeps the start of an outage when the app is hidden and shown again while Otto still can't be reached", async () => {
		const { phone, drop, dials, unreachable, clock } = await linked();
		unreachable(true);
		clock.now = 9_000;
		drop();
		await until(() => phone.state.reach === "down");
		expect(phone.state.since).toBe(9_000);
		// Hidden, then shown an hour later, Otto still down: it says down since the outage began, not since it was shown.
		phone.unlink();
		clock.now = 9_000 + 3_600_000;
		const before = dials();
		phone.link();
		expect(phone.state).toMatchObject({ reach: "down", since: 9_000 });
		await until(() => dials() >= before + 2);
		expect(phone.state).toMatchObject({ reach: "down", since: 9_000 });
		// Live again, the outage ends: a later drop starts a new one.
		unreachable(false);
		await until(() => phone.state.reach === "up");
		clock.now = 20_000_000;
		unreachable(true);
		drop();
		await until(() => phone.state.reach === "down");
		expect(phone.state.since).toBe(20_000_000);
	});

	it("isn't in an outage after the app was hidden while linked: shown again, it is linking", async () => {
		const { phone, unreachable, clock } = await linked();
		phone.unlink();
		await until(() => phone.state.reach === "down");
		unreachable(true);
		clock.now = 50_000;
		phone.link();
		expect(phone.state.reach).toBe("connecting");
		await until(() => phone.state.reach === "down");
		expect(phone.state.since).toBe(50_000);
	});
});

describe("the phone when the owner's Access login ends", () => {
	it("redials a dropped link without asking the owner to log in while the login holds", async () => {
		const { phone, drop, dials, access, states } = await linked();
		const before = dials();
		drop();
		await until(() => phone.state.reach === "up" && dials() === before + 1);
		expect(access.checks).toBe(1);
		expect(states.some((state) => state.reach === "logged_out")).toBe(false);
	});

	it("says the login ended, not that Otto can't be reached, and dials no more", async () => {
		const { phone, drop, dials, access, unreachable } = await linked();
		// Access refuses every dial now: a browser sees only a failed WebSocket.
		unreachable(true);
		access.session = "ended";
		const before = dials();
		drop();
		await until(() => phone.state.reach === "logged_out");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(dials()).toBe(before);
		expect(phone.state.reach).toBe("logged_out");
		await expect(phone.say("lost")).rejects.toMatchObject({ outcome: "not_sent" });
	});

	it("stays logged out when hidden and shown again, and asks Access again then", async () => {
		const { phone, drop, dials, access, unreachable } = await linked();
		unreachable(true);
		access.session = "ended";
		drop();
		await until(() => phone.state.reach === "logged_out");
		phone.unlink();
		const checks = access.checks;
		const before = dials();
		phone.link();
		expect(phone.state.reach).toBe("logged_out");
		// The dial on showing is refused; Access is asked again, and the login still ended.
		await until(() => access.checks === checks + 1);
		expect(dials()).toBe(before + 1);
		expect(phone.state.reach).toBe("logged_out");
		// Logged in again (in another tab, say): shown again, the phone links and is live.
		phone.unlink();
		unreachable(false);
		access.session = "valid";
		phone.link();
		await until(() => phone.state.reach === "up");
	});

	it("takes a session check that never answers as unknown: it redials, and never asks the owner to log in", async () => {
		const { phone, drop, dials, access, states } = await linked();
		access.session = "stalled";
		const before = dials();
		drop();
		// The check is still pending, yet the phone dials again once it timed out, and Otto is live.
		await until(() => phone.state.reach === "up" && dials() === before + 1);
		expect(access.checks).toBe(1);
		expect(states.some((state) => state.reach === "logged_out")).toBe(false);
	});

	it("keeps redialing while every session check stalls and Otto can't be reached, then links once it can", async () => {
		const { phone, drop, dials, access, unreachable, states } = await linked();
		access.session = "stalled";
		unreachable(true);
		const before = dials();
		drop();
		await until(() => dials() >= before + 3);
		expect(phone.state.reach).toBe("down");
		unreachable(false);
		await until(() => phone.state.reach === "up");
		expect(states.some((state) => state.reach === "logged_out")).toBe(false);
	});

	it("takes an unknown answer (offline) as Otto out of reach, and keeps redialing", async () => {
		const { phone, drop, dials, access, unreachable } = await linked();
		unreachable(true);
		access.session = "unknown";
		const before = dials();
		drop();
		await until(() => dials() >= before + 2);
		expect(phone.state.reach).toBe("down");
	});
});

describe("the phone's word from Otto on the factory", () => {
	it("holds FactoryReach beside the Conversation: can't be reached and no Snapshot yet, then live as Otto says", async () => {
		const { otto, phone } = await linked();
		await until(() => phone.state.factory !== undefined);
		expect(phone.state.factory).toEqual({ reachable: false, snapshotAt: null });
		const before = Date.now();
		await otto.refreshView({ readAt: Date.now(), tickets: [], agents: [] });
		await until(() => phone.state.factory?.snapshotAt != null);
		expect(phone.state.factory?.snapshotAt).toBeGreaterThanOrEqual(before);
		expect(phone.state.factory?.reachable).toBe(false);
		otto.setFactoryReachable(true);
		await until(() => phone.state.factory?.reachable === true);
		otto.setFactoryReachable(false);
		await until(() => phone.state.factory?.reachable === false);
	});

	it("follows it again after a redial, without a reload", async () => {
		const { otto, phone, drop } = await linked();
		await until(() => phone.state.factory !== undefined);
		drop();
		await until(() => phone.state.reach === "down");
		otto.setFactoryReachable(true);
		await until(() => phone.state.reach === "up" && phone.state.factory?.reachable === true);
	});
});

describe("Factory activity on the phone", () => {
	const view = (title: string, readAt = Date.now()) => ({
		readAt,
		tickets: [
			{
				key: "geut-otto-1-0badc0de",
				title,
				stage: "work",
				status: "active",
				statusReason: null,
				needsUser: false,
				progress: { done: 0, total: 1, current: null },
				updatedAt: "2026-12-18T09:00:00.000Z",
				waiting: null,
			},
		],
		agents: [],
	});
	const title = ({ activity }: PhoneState) => activity?.value.view?.running[0]?.title;

	it("says there is no view yet, then follows Otto's, with no model call", async () => {
		const calls = { count: 0 };
		const { otto, phone } = await linked({ calls });
		await until(() => phone.state.activity?.live === true);
		expect(phone.state.activity?.value).toEqual({ link: { linked: false }, viewFailed: false, view: null });
		otto.setFactoryReachable(true);
		await otto.refreshView(view("One"));
		await until(() => title(phone.state) === "One");
		await until(() => phone.state.activity?.value.link.since !== undefined);
		await otto.refreshView(view("Two", Date.now() + 1));
		await until(() => title(phone.state) === "Two");
		expect(calls.count).toBe(0);
	});

	it("keeps the last one across a drop, as not live, and never shows it as live once linked again", async () => {
		const { otto, phone, states, unreachable, drop } = await linked();
		otto.setFactoryReachable(true);
		await otto.refreshView(view("Before"));
		await until(() => title(phone.state) === "Before" && phone.state.activity?.live === true);
		unreachable(true);
		drop();
		await until(() => phone.state.reach === "down" && phone.state.activity?.live === false);
		expect(title(phone.state)).toBe("Before");
		await otto.refreshView(view("After", Date.now() + 1));
		const dropped = states.length;
		unreachable(false);
		await until(() => phone.state.activity?.live === true && title(phone.state) === "After");
		const again = states.slice(dropped).filter(({ reach, activity }) => reach === "up" && activity?.live);
		expect(new Set(again.map(title))).toEqual(new Set(["After"]));
	});
});

describe("Otto's name on the phone", () => {
	it('is "Otto" until the owner names it, then follows a rename live, and again after a redial', async () => {
		const { otto, phone, drop } = await linked();
		expect(phone.state.name).toBe("Otto");
		await phone.say("/character name Ada");
		await until(() => phone.state.name === "Ada");
		drop();
		await until(() => phone.state.reach === "down");
		// The last name known, while Otto can't be reached.
		expect(phone.state.name).toBe("Ada");
		await otto.say({ sayId: toSayId("s1"), text: "/character name Grace" });
		await until(() => phone.state.reach === "up" && phone.state.name === "Grace");
	});
});

describe("Otto's Character settings from the phone", () => {
	const DEFAULTS = { name: "Otto", description: "", humor: 50, honesty: 50, initiative: 50 };

	it("are read as `/character` last set them, with their bands, and again after each redial", async () => {
		const { phone, drop } = await linked();
		await phone.say("/character honesty 90");
		const { settings, bands } = await phone.characterSettings();
		expect(settings).toEqual({ ...DEFAULTS, honesty: 90 });
		expect(bands.honesty).toHaveLength(5);
		for (let i = 0; i < 5; i++) {
			drop();
			await until(() => phone.state.reach === "down");
			await until(() => phone.state.reach === "up");
			// At once: the page reads as soon as Otto can be reached.
			expect((await phone.characterSettings()).settings.honesty).toBe(90);
		}
	});

	it("are changed with no line in the Conversation, and the new name shows on every phone", async () => {
		const session = await linked();
		const { phone } = session;
		const other = await session.open();
		expect(await phone.updateCharacter({ name: " Ada ", humor: 0 })).toEqual({
			result: "saved",
			settings: { ...DEFAULTS, name: "Ada", humor: 0 },
		});
		for (const each of [phone, other]) await until(() => each.state.name === "Ada");
		expect(phone.state.entries).toEqual([]);
	});

	it("stay as they are when Otto refuses a change, resolving to which setting and why", async () => {
		const { phone } = await linked();
		expect(await phone.updateCharacter({ name: "a".repeat(33), humor: 1 })).toEqual({
			result: "invalid",
			problems: [{ field: "name", problem: "A name is at most 32 characters: this one has 33." }],
		});
		expect((await phone.characterSettings()).settings).toEqual(DEFAULTS);
	});

	it("aren't known to be saved when the link drops first; sent again, they are", async () => {
		const { otto, phone, drop, deaf } = await linked();
		deaf.on = true;
		const failed = phone.updateCharacter({ name: "Ada" }).catch((error: unknown) => error);
		const deadline = Date.now() + 5_000;
		while ((await otto.characterSettings()).settings.name !== "Ada" && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		drop();
		deaf.on = false;
		expect(await failed).toBeInstanceOf(SaveFailure);
		expect(await failed).toMatchObject({ outcome: "unconfirmed" });
		await until(() => phone.state.reach === "up");
		expect(await phone.updateCharacter({ name: "Ada" })).toMatchObject({ result: "saved" });
	});

	it("aren't known to be saved when Otto's word doesn't come over an open link; sent again, they are", async () => {
		const { phone, deaf } = await linked({}, ECHO_MODEL, 200);
		deaf.on = true;
		await expect(phone.updateCharacter({ name: "Ada" })).rejects.toMatchObject({
			name: "SaveFailure",
			outcome: "unconfirmed",
			message: "Otto didn't answer in time",
		});
		expect(phone.state.reach).toBe("up");
		deaf.on = false;
		expect(await phone.updateCharacter({ name: "Ada" })).toMatchObject({ result: "saved" });
	});

	it("aren't sent or read when Otto can't be reached", async () => {
		const { otto, phone } = await linked();
		phone.unlink();
		await until(() => phone.state.reach === "down");
		await expect(phone.updateCharacter({ name: "Ada" })).rejects.toMatchObject({ outcome: "not_sent" });
		await expect(phone.characterSettings()).rejects.toThrow("Otto can't be reached");
		expect((await otto.characterSettings()).settings).toEqual(DEFAULTS);
	});
});

describe("Otto's Chord URL", () => {
	it("is /chord on the page's own host, over wss: for an https page", () => {
		expect(chordUrl({ protocol: "https:", host: "otto.example.com" })).toBe("wss://otto.example.com/chord");
		expect(chordUrl({ protocol: "http:", host: "127.0.0.1:8787" })).toBe("ws://127.0.0.1:8787/chord");
	});
});

describe("the phone's notifications through Otto's Push", () => {
	it("reads Otto's VAPID key, gives Otto its subscription, and asks for the confirmation push", async () => {
		const subscriber = await testSubscriber();
		const { otto, phone } = await linked();
		await until(() => phone.state.push !== undefined);
		expect(phone.state.push).toEqual({ publicKey: await otto.vapidPublicKey(), subscribed: false, membership: "" });
		// No push port here, so the confirmation goes nowhere; what matters is that Otto keeps the subscription.
		expect(await phone.keepsPush("https://push.example.net/phone")).toBe(false);
		await phone.turnOnPush({ endpoint: "https://push.example.net/phone", keys: subscriber.keys });
		await until(() => phone.state.push?.subscribed === true);
		expect(phone.state.push?.membership).toMatch(/^1:/);
		// Otto keeps this browser's own subscription, not just some subscription.
		expect(await phone.keepsPush("https://push.example.net/phone")).toBe(true);
		expect(await phone.keepsPush("https://push.example.net/another-phone")).toBe(false);
	});

	it("passes on Otto's refusal of a subscription, and fails without a link", async () => {
		const subscriber = await testSubscriber();
		const { phone, drop } = await linked();
		await expect(
			phone.turnOnPush({ endpoint: "http://push.example.net/phone", keys: subscriber.keys }),
		).rejects.toMatchObject({ code: "refused_endpoint" });
		phone.unlink();
		drop();
		await until(() => phone.state.reach !== "up");
		await expect(
			phone.turnOnPush({ endpoint: "https://push.example.net/phone", keys: subscriber.keys }),
		).rejects.toThrow("Otto can't be reached");
		await expect(phone.keepsPush("https://push.example.net/phone")).rejects.toThrow("Otto can't be reached");
	});
});

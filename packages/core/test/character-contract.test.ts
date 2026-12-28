import { createHost, type Host, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Character } from "../src/character-contract.ts";
import type { OttoPrincipal } from "../src/conversation.ts";
import { Otto } from "../src/otto.ts";
import { toSayId } from "../src/protocol.ts";
import { ECHO_MODEL, echoModels } from "../src/testing.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

describe("Character over Chord", () => {
	it('says "Otto" until the owner names it, then follows each rename live, and no other change', async () => {
		const otto = await Otto.open({
			storage: new MemoryStorage(),
			models: echoModels(),
			model: ECHO_MODEL,
			wakeHost: async () => {},
		});
		cleanup.push(() => otto.close());
		const server = await otto.serveConversation({ onError: () => {} });
		cleanup.push(() => server.close(context));
		const client: Host<OttoPrincipal> = createHost<OttoPrincipal>({ onError: () => {} });
		await client.load([], context);
		cleanup.push(() => client.close(context));
		const [near, far] = memoryLinkPair();
		server.accept(far, { principal: { kind: "owner" } }, context);
		client.connect(near, { principal: { kind: "otto" } }, context);
		const character = await client.get(Character, {}, context);
		cleanup.push(async () => character.release());
		expect(character.name.value).toBe("Otto");

		await otto.say({ sayId: toSayId("s1"), text: "/character name Ada" });
		await vi.waitFor(() => expect(character.name.value).toBe("Ada"));
		await otto.say({ sayId: toSayId("s2"), text: "/character humor 90" });
		await otto.say({ sayId: toSayId("s3"), text: "/character name Grace Hopper" });
		await vi.waitFor(() => expect(character.name.value).toBe("Grace Hopper"));
	});
});

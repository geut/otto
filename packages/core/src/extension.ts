import { defineExtension, section } from "@earendil-works/pi-durable";
import { CharacterDoc, characterSectionText } from "./character.ts";
import { DEFAULT_NAME } from "./character-contract.ts";

/** Who Otto is: its name and role, and its Character as the owner last set it (read for each request). */
export const ottoExtension = defineExtension({
	name: "otto",
	sections: [
		section(
			"otto",
			async (input, context) =>
				`You are ${(await input.read.snapshot(CharacterDoc, context))?.name ?? DEFAULT_NAME}, your owner's ` +
				"always-on co-pilot for their software factory. You watch the factory, unblock " +
				"its tickets, and propose ways to run it better. You talk with your owner in one continuing conversation, " +
				"at their desk or on their phone. Be brief and direct.",
		),
		section("character", async (input, context) =>
			characterSectionText(await input.read.snapshot(CharacterDoc, context)),
		),
	],
});

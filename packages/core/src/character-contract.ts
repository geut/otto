// The Chord contract for Otto's Character: its name, which the phone and the bridge hold to say who speaks, and the
// owner's settings, which only their own login reads and changes. The object serves it beside the Conversation. Chord
// only, so a client imports it without the Harness.
import { arr, evolve, int, lit, num, obj, oneOf, opt, remote, type Static, str, union } from "@earendil-works/chord";
import { OttoHost } from "./conversation.ts";

/** Otto's name until the owner sets one, and what a client shows while it doesn't know the name. */
export const DEFAULT_NAME = "Otto";

const DialValue = int({ min: 0, max: 100 });

/** Otto's whole Character: its name, the owner's description of it (empty for none), and the Dials. */
export const CharacterSettings = obj({
	name: str(),
	description: str(),
	humor: DialValue,
	honesty: DialValue,
	initiative: DialValue,
});
export type CharacterSettings = Static<typeof CharacterSettings>;

/**
 * The settings to change, and only those: one left out stays as it is stored. Any text and number is let through here,
 * so that Otto answers a bad one with its problem. An empty description clears it.
 */
export const CharacterChange = obj({
	name: opt(str()),
	description: opt(str()),
	humor: opt(num()),
	honesty: opt(num()),
	initiative: opt(num()),
});
export type CharacterChange = Static<typeof CharacterChange>;

/** Why one setting of a change was refused, in words for the owner. */
const CharacterProblem = obj({
	field: oneOf("name", "description", "humor", "honesty", "initiative"),
	problem: str(),
});
export type CharacterProblem = Static<typeof CharacterProblem>;

/** What a change came to: the settings as now stored, or every setting refused and why. One refused changes nothing. */
export const CharacterOutcome = union([
	obj({ result: lit("saved"), settings: CharacterSettings }),
	obj({ result: lit("invalid"), problems: arr(CharacterProblem) }),
]);
export type CharacterOutcome = Static<typeof CharacterOutcome>;

/** One Dial's bands, lowest first: the values each covers (`from` and `to` included), and what it means to the owner. */
const DialBands = arr(obj({ from: DialValue, to: DialValue, text: str() }));

/** The settings, and each Dial's bands, so that a client can explain any value while the owner picks one. */
export const CharacterRead = obj({
	settings: CharacterSettings,
	bands: obj({ humor: DialBands, honesty: DialBands, initiative: DialBands }),
});
export type CharacterRead = Static<typeof CharacterRead>;

const CharacterV1 = remote("otto.character", {
	version: 1,
	params: {},
	hostAddress: () => OttoHost(),
	state: {
		/** Otto's name: one line of the owner's text, to be shown as text only. */
		name: str(),
	},
});

/**
 * Otto's Character for its clients. Version 2 adds the owner's settings, for their own login only (any other is refused
 * with `forbidden`): `settings` reads them, and `update` changes them as `/character` does, with no line in the
 * Conversation. An update sets values, so one whose result was lost can be made again. The object still binds clients of
 * version 1, which has `name` alone.
 */
export const Character = evolve(CharacterV1, (e) =>
	e.addMethod("settings", obj({}), CharacterRead).addMethod("update", CharacterChange, CharacterOutcome),
);

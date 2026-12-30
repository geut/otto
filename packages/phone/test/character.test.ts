import type { CharacterRead, CharacterSettings } from "@otto/core/character";
import { describe, expect, it } from "vitest";
import { CharacterForm } from "../src/character.ts";

const STORED: CharacterSettings = { name: "Otto", description: "Dry.", humor: 50, honesty: 50, initiative: 50 };
const bands = [
	{ from: 0, to: 49, text: "Low." },
	{ from: 50, to: 100, text: "High." },
];
const read = (settings: Partial<CharacterSettings> = {}): CharacterRead => ({
	settings: { ...STORED, ...settings },
	bands: { humor: bands, honesty: bands, initiative: bands },
});
const saved = (settings: Partial<CharacterSettings>) =>
	({ result: "saved", settings: { ...STORED, ...settings } }) as const;

describe("the Character form", () => {
	it("explains each Dial's value as it moves", () => {
		const form = new CharacterForm(read());
		expect(form.explanation("humor")).toBe("High.");
		form.edit("humor", 49);
		expect(form.values.humor).toBe(49);
		expect(form.explanation("humor")).toBe("Low.");
	});

	it("sends only what was changed, one save at a time, and says Saved only once Otto confirmed it", () => {
		const form = new CharacterForm(read());
		expect(form.begin()).toBeUndefined();
		expect(form.text).toBe("Nothing to save: nothing changed.");
		form.edit("name", " Ada ");
		form.edit("humor", 0);
		form.edit("honesty", 60);
		form.edit("honesty", 50);
		expect(form.unsaved).toBe(true);
		expect(form.begin()).toEqual({ name: " Ada ", humor: 0 });
		expect(form.text).toBe("Saving…");
		expect(form.begin()).toBeUndefined();
		// With what `/character` changed meanwhile.
		form.settled(saved({ name: "Ada", humor: 0, honesty: 70 }));
		expect(form.text).toBe("Saved.");
		expect(form.values).toEqual({ ...STORED, name: "Ada", humor: 0, honesty: 70 });
		expect(form.unsaved).toBe(false);
		form.edit("humor", 1);
		expect(form.text).toBe("");
	});

	it("keeps what is changed while a save is on its way, and says it isn't saved", () => {
		const form = new CharacterForm(read());
		form.edit("name", "Ada");
		form.begin();
		form.edit("description", "Brief.");
		form.settled(saved({ name: "Ada" }));
		expect(form.text).toBe("Saved, but not what you changed since.");
		expect(form.begin()).toEqual({ description: "Brief." });
	});

	it("keeps refused edits with each reason, until that field is changed", () => {
		const form = new CharacterForm(read());
		form.edit("name", "");
		form.edit("description", "long");
		form.edit("humor", 10);
		form.begin();
		form.settled({
			result: "invalid",
			problems: [
				{ field: "name", problem: "Empty." },
				{ field: "description", problem: "Too long." },
			],
		});
		expect(form.text).toBe("Not saved. Check Name, Description.");
		expect([form.problem("name"), form.problem("description"), form.problem("humor")]).toEqual([
			"Empty.",
			"Too long.",
			undefined,
		]);
		form.edit("name", "Ada");
		expect(form.problem("name")).toBeUndefined();
		expect(form.text).toBe("Not saved. Check Description.");
		form.edit("description", "Brief.");
		expect(form.text).toBe("");
		expect(form.begin()).toEqual({ name: "Ada", description: "Brief.", humor: 10 });
	});

	it("keeps the edits of a save that failed, to try again", () => {
		const form = new CharacterForm(read());
		form.edit("name", "Ada");
		form.begin();
		form.lost("not_sent", "Otto can't be reached");
		expect(form.failed).toBe(true);
		expect(form.text).toBe("Not saved: Otto can't be reached. Your changes are still here.");
		expect(form.begin()).toEqual({ name: "Ada" });
		form.lost("unconfirmed", "the link dropped");
		expect(form.text).toMatch(/^Not confirmed: the link dropped\./);
		// Otto may hold "Ada": put back, the old name must be sent too.
		form.edit("name", "Otto");
		expect(form.unsaved).toBe(true);
		expect(form.begin()).toEqual({ name: "Otto" });
		form.settled(saved({}));
		expect(form.unsaved).toBe(false);
	});

	it("read again, takes what changed elsewhere and keeps the owner's edits", () => {
		const form = new CharacterForm(read());
		form.edit("name", "Ada");
		form.reload(read({ honesty: 70 }));
		expect(form.values).toEqual({ ...STORED, name: "Ada", honesty: 70 });
		expect(form.begin()).toEqual({ name: "Ada" });
		// A save without Otto's word turns out to have been made.
		form.lost("unconfirmed", "the link dropped");
		form.reload(read({ name: "Ada", honesty: 70 }));
		expect(form.unsaved).toBe(false);
		expect(form.failed).toBe(false);
	});

	it("read again after a failed save, still says so while the edits aren't saved", () => {
		for (const outcome of ["not_sent", "unconfirmed"] as const) {
			const form = new CharacterForm(read());
			form.edit("humor", 80);
			form.begin();
			form.lost(outcome, "the link dropped");
			const { text } = form;
			form.reload(read({ honesty: 70 }));
			expect(form.values).toEqual({ ...STORED, humor: 80, honesty: 70 });
			expect(form.failed).toBe(true);
			expect(form.text).toBe(text);
			expect(form.begin()).toEqual({ humor: 80 });
		}
	});
});

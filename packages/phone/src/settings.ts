// The Settings screen: a dialog that lists what can be set, now Otto's Character alone, and the form for it
// (`character.ts` keeps its edits). Text from Otto goes in as text (`textContent`) or as a field's value.
import type { CharacterChange, CharacterOutcome, CharacterRead } from "@otto/core/character";
import { CharacterForm, DIALS, FIELDS, type Field } from "./character.ts";
import { type PhoneState, SaveFailure } from "./client.ts";

export type SettingsOptions = {
	readonly state: () => PhoneState;
	readonly read: () => Promise<CharacterRead>;
	readonly update: (change: CharacterChange) => Promise<CharacterOutcome>;
	/** Tells a screen reader what a save came to once the screen is closed: the open dialog hides the page from it. */
	readonly announce: (text: string) => void;
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const setText = (node: HTMLElement, text: string) => {
	if (node.textContent !== text) node.textContent = text;
};

export class SettingsScreen {
	readonly #options: SettingsOptions;
	readonly #open = $<HTMLButtonElement>("settings-open");
	readonly #unsaved = $<HTMLElement>("settings-unsaved");
	readonly #dialog = $<HTMLDialogElement>("settings");
	readonly #title = $<HTMLElement>("settings-title");
	readonly #back = $<HTMLButtonElement>("settings-back");
	readonly #list = $<HTMLElement>("settings-list");
	/** What a save came to, when the owner is back on the list. */
	readonly #listStatus = $<HTMLElement>("settings-status");
	readonly #character = $<HTMLElement>("character");
	readonly #reading = $<HTMLElement>("character-reading");
	readonly #readAgain = $<HTMLButtonElement>("character-read-again");
	readonly #formNode = $<HTMLFormElement>("character-form");
	readonly #foot = $<HTMLElement>("character-foot");
	readonly #status = $<HTMLElement>("character-status");
	readonly #save = $<HTMLButtonElement>("character-save");
	readonly #discard = $<HTMLButtonElement>("character-discard");
	readonly #inputs = Object.fromEntries(FIELDS.map((field) => [field, $(`character-${field}`)])) as Readonly<
		Record<Field, HTMLInputElement | HTMLTextAreaElement>
	>;

	/** Whether the dialog shows Character, or the list of settings. */
	#inCharacter = false;
	/** The Character as read, with the owner's edits: kept when the screen closes, while it holds unsaved ones. */
	#form: CharacterForm | undefined;
	/** Whether to read the Character from Otto as soon as Otto can be reached. */
	#wantsRead = false;
	#readError: string | undefined;
	/** Counts reads and saves, so that a read they overtook is ignored. */
	#reads = 0;

	constructor(options: SettingsOptions) {
		this.#options = options;
		this.#open.addEventListener("click", () => {
			if (this.#dialog.open) return;
			this.#show(false);
			this.#dialog.showModal();
			$("settings-character").focus();
		});
		$("settings-close").addEventListener("click", () => this.#dialog.close());
		// Escape closes it too, as the browser does for any modal dialog.
		this.#dialog.addEventListener("close", () => this.#open.focus());
		$("settings-character").addEventListener("click", () => this.#openCharacter());
		this.#back.addEventListener("click", () => {
			this.#show(false);
			$("settings-character").focus();
		});
		this.#readAgain.addEventListener("click", () => {
			this.#title.focus();
			this.#wantsRead = true;
			this.draw();
		});
		for (const field of FIELDS) {
			const input = this.#inputs[field];
			input.addEventListener("input", () => {
				this.#form?.edit(field, input.type === "range" ? Number(input.value) : input.value);
				this.draw();
			});
		}
		this.#formNode.addEventListener("submit", (event) => {
			event.preventDefault();
			void this.#send();
		});
		this.#discard.addEventListener("click", () => {
			if (this.#form?.saving) return;
			this.#title.focus();
			this.#form = undefined;
			this.#wantsRead = true;
			this.draw();
		});
	}

	#show(character: boolean): void {
		this.#inCharacter = character;
		setText(this.#title, character ? "Character" : "Settings");
		this.#back.hidden = !character;
		this.#list.hidden = character;
		setText(this.#listStatus, "");
		this.#character.hidden = !character;
		this.#dialog.scrollTop = 0;
	}

	#openCharacter(): void {
		// Read again each time: `/character` may have changed it. Only unsaved edits stay, and a form whose save is on its
		// way: what Otto says of it decides what is unsaved.
		if (!this.#form?.saving && !this.#form?.unsaved) this.#form = undefined;
		this.#wantsRead = !this.#form?.saving;
		this.#show(true);
		this.draw();
		// Not a field, which would open the phone's keyboard over the rest.
		this.#title.focus();
	}

	/** Draws the screen again: an edit, a save or whether Otto can be reached changed. */
	draw(): void {
		const form = this.#form;
		const left = form?.unsaved === true && !form.saving;
		this.#unsaved.hidden = !left;
		if (!this.#dialog.open || !this.#inCharacter) return;
		const { reach } = this.#options.state();
		if (this.#wantsRead && reach === "up") void this.#read();

		setText(this.#reading, form !== undefined ? "" : this.#readingText(reach));
		this.#readAgain.hidden = form !== undefined || this.#readError === undefined;
		this.#formNode.hidden = form === undefined;
		if (form === undefined) return;
		for (const field of FIELDS) {
			const input = this.#inputs[field];
			const value = String(form.values[field]);
			// Set only when it differs, which would move the caret.
			if (input.value !== value) input.value = value;
			const problem = form.problem(field);
			const says = $(`character-${field}-problem`);
			setText(says, problem ?? "");
			says.hidden = problem === undefined;
			input.setAttribute("aria-invalid", String(problem !== undefined));
		}
		for (const dial of DIALS) {
			const value = String(form.values[dial]);
			const explanation = form.explanation(dial);
			setText($(`character-${dial}-value`), value);
			setText($(`character-${dial}-band`), explanation);
			this.#inputs[dial].setAttribute("aria-valuetext", `${value}. ${explanation}`);
		}
		setText(this.#status, form.text);
		this.#status.classList.toggle("error", form.failed || FIELDS.some((field) => form.problem(field) !== undefined));
		setText(this.#save, form.failed ? "Try again" : "Save");
		// Not `disabled`, which would drop the keyboard's focus: a save on its way takes no other.
		this.#save.setAttribute("aria-disabled", String(form.saving));
		const hadFocus = document.activeElement === this.#discard;
		this.#discard.hidden = !left;
		if (hadFocus && !left) this.#save.focus();
	}

	#readingText(reach: PhoneState["reach"]): string {
		if (this.#readError !== undefined) return `Otto's Character couldn't be read: ${this.#readError}.`;
		if (reach === "logged_out") return "Your login ended. Close Settings and log in again.";
		if (reach !== "up") return "Otto can't be reached now. Its Character shows here once it can.";
		return "Reading Otto's Character…";
	}

	async #read(): Promise<void> {
		this.#wantsRead = false;
		this.#readError = undefined;
		const read = ++this.#reads;
		try {
			const character = await this.#options.read();
			if (read !== this.#reads) return;
			if (this.#form === undefined) this.#form = new CharacterForm(character);
			else this.#form.reload(character);
		} catch (error) {
			if (read !== this.#reads) return;
			// The link dropped: read once it is back. Otherwise Otto refused, and the owner may ask again.
			if (this.#options.state().reach !== "up") this.#wantsRead = true;
			else this.#readError = error instanceof Error ? error.message : String(error);
		}
		this.draw();
	}

	async #send(): Promise<void> {
		const form = this.#form;
		if (form === undefined || form.saving) return;
		const change = form.begin();
		if (change !== undefined) this.#reads += 1;
		this.draw();
		this.#foot.scrollIntoView({ block: "nearest" });
		if (change === undefined) return;
		try {
			form.settled(await this.#options.update(change));
		} catch (error) {
			const outcome = error instanceof SaveFailure ? error.outcome : "unconfirmed";
			const ended = this.#options.state().reach === "logged_out";
			form.lost(outcome, ended ? "your login ended" : error instanceof Error ? error.message : String(error));
		}
		this.draw();
		if (!this.#dialog.open || !this.#inCharacter) {
			const text = `Otto's Character: ${form.text}`;
			if (this.#dialog.open) setText(this.#listStatus, text);
			else this.#options.announce(text);
			return;
		}
		// To what Otto refused, whose reason is read with it.
		const wrong = FIELDS.find((field) => form.problem(field) !== undefined);
		if (wrong !== undefined) this.#inputs[wrong].focus();
		else this.#foot.scrollIntoView({ block: "nearest" });
	}
}

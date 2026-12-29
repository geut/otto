// Draws a Needs you's controls (`answers.ts` decides them): the exact gated call with "Go ahead" and "Don't", or a
// question with a button per option and a field for the owner's own words; and "Dismiss", apart from them. All text goes in as text (`textContent`).
// Controls already drawn are updated in place, so typed words and the keyboard's focus survive every change around them.
import { type Choice, type Controls, choicesOf, visibleArgs } from "./answers.ts";
import type { OpenNeedsYou } from "./client.ts";
import { visible } from "./view.ts";

export type DrawOptions = {
	/** Whether Otto can take an answer or a dismissal now. */
	readonly up: boolean;
	/** Whether to show Otto's reasoning too: where the Needs you's own line isn't shown. */
	readonly reasoning?: boolean;
	readonly send: (item: OpenNeedsYou, choice: Choice) => void;
	/** Closes it without an answer. */
	readonly dismiss: (item: OpenNeedsYou) => void;
};

type Drawn = { readonly shape: string; controls: Controls; options: DrawOptions };
const drawn = new WeakMap<HTMLElement, Drawn>();

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = visible(text);
	return node;
};

/** The controls drawn in `host`, if any. */
export const controlsIn = (host: ParentNode) => host.querySelector<HTMLElement>(":scope > .controls");

/**
 * Scrolls `view` to `line`'s top; to its controls' top when the line is taller than the view (they start with the
 * decision too); or to the answer buttons when not even the first would be in view then, with as much above them as fits.
 */
export function reveal(view: HTMLElement, line: HTMLElement): void {
	// Less than the view's height: what is scrolled to keeps a margin, for its outline.
	const room = view.clientHeight - 16;
	const controls = line.classList.contains("controls") ? line : controlsIn(line);
	if (line.offsetHeight <= room || controls === null) {
		line.scrollIntoView({ block: "start" });
		return;
	}
	const actions = controls.querySelector<HTMLElement>(".actions");
	const first = actions?.querySelector("button");
	const span = (first?.getBoundingClientRect().bottom ?? 0) - controls.getBoundingClientRect().top;
	if (actions === null || span <= room) controls.scrollIntoView({ block: "start" });
	else actions.scrollIntoView({ block: actions.offsetHeight <= room ? "end" : "start" });
}

/** Whether an answer or a dismissal is on its way: nothing else can be sent. */
const busy = ({ state }: Controls) => state === "sending" || state === "dismissing";

/** Draws `controls` in `host`, or removes the ones there when undefined. */
export function drawControls(host: HTMLElement, controls: Controls | undefined, options: DrawOptions): void {
	let block = controlsIn(host);
	if (controls === undefined) {
		block?.remove();
		return;
	}
	if (block === null) {
		block = element("div", "controls");
		block.setAttribute("role", "group");
		// Focused by the page, not by Tab: where a notification lands. Not one of its buttons, which a stray Enter would press.
		block.tabIndex = -1;
		// The page announces what changes here (`#answers`), so the Conversation's live region doesn't say it again.
		block.setAttribute("aria-live", "off");
		host.append(block);
	}
	const shape = JSON.stringify("item" in controls ? controls.item : controls.id);
	const hadFocus = block.contains(document.activeElement);
	if (drawn.get(block)?.shape !== shape) {
		block.replaceChildren(...("item" in controls ? parts(block, controls.item, options) : []), element("p", "state"));
		block.setAttribute(
			"aria-label",
			"item" in controls ? named("Needs you", controls.item) : `Needs you ${controls.id}`,
		);
	}
	drawn.set(block, { shape, controls, options });
	block.dataset.state = controls.state;
	const status = block.querySelector(".state") as HTMLElement;
	if (status.textContent !== visible(controls.status)) status.textContent = visible(controls.status);
	const off = busy(controls) || !options.up;
	// Not `disabled`, which would drop the keyboard's focus: `press` checks it.
	for (const button of block.querySelectorAll("button")) button.setAttribute("aria-disabled", String(off));
	const words = block.querySelector("input");
	if (words !== null) words.readOnly = busy(controls);
	const retry = block.querySelector<HTMLButtonElement>(".retry");
	if (retry !== null) {
		retry.hidden = controls.state !== "unconfirmed";
		if (controls.state === "unconfirmed") retry.setAttribute("aria-label", named("Try again", controls.item));
	}
	// What had the focus may be gone: the focus stays here rather than going back to the top of the page.
	const active = document.activeElement;
	if (hadFocus && (!block.contains(active) || (active as HTMLElement).hidden)) block.focus({ preventScroll: true });
}

/** An accessible name: what is seen, then the decision it is about. */
const named = (label: string, item: OpenNeedsYou) => visible(`${label}: ${item.decision}`);

/** What is decided, and the controls to answer or dismiss it. */
function parts(block: HTMLElement, item: OpenNeedsYou, { reasoning }: DrawOptions): HTMLElement[] {
	const press = (act: Choice | "dismiss") => {
		const now = drawn.get(block);
		if (now === undefined || !("item" in now.controls) || busy(now.controls) || !now.options.up) return;
		if (act === "dismiss") now.options.dismiss(now.controls.item);
		else now.options.send(now.controls.item, act);
	};
	const button = (label: string, className: string, name: string, act?: () => Choice | "dismiss" | undefined) => {
		const node = element("button", className, label);
		node.type = act === undefined ? "submit" : "button";
		node.setAttribute("aria-label", name);
		if (act !== undefined) {
			node.addEventListener("click", () => {
				const chosen = act();
				if (chosen !== undefined) press(chosen);
			});
		}
		return node;
	};
	const shown: HTMLElement[] = [];
	if (item.call === undefined) shown.push(element("p", "decision", item.decision));
	else {
		const args = element("pre", "args", visibleArgs(item.call.args));
		// It scrolls when long: reached and scrolled with the keyboard too.
		args.tabIndex = 0;
		args.setAttribute("role", "region");
		args.setAttribute("aria-label", named(`The whole arguments of ${item.call.tool}`, item));
		shown.push(element("p", "decision", `Let Otto run ${item.call.tool} with exactly:`), args);
	}
	if (reasoning) shown.push(element("p", "reasoning", `Otto's reasoning: ${item.reasoning}`));
	const choices = element("div", "actions");
	for (const choice of choicesOf(item)) {
		choices.append(button(choice.label, "choice", named(choice.label, item), () => choice));
	}
	shown.push(choices);
	if (item.call === undefined) {
		const form = element("form", "words");
		const words = element("input", "own");
		words.type = "text";
		words.autocomplete = "off";
		words.enterKeyHint = "send";
		words.placeholder = "Or in your own words";
		words.setAttribute("aria-label", named("Answer in your own words", item));
		form.append(words, button("Send", "send", named("Send your own words", item)));
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const text = words.value.trim();
			if (text === "") words.focus();
			else press({ answer: text, label: text });
		});
		shown.push(form);
	}
	const retry = button("Try again", "retry", "Try again", () => {
		const now = drawn.get(block)?.controls;
		return now?.state === "unconfirmed" ? now.retry : undefined;
	});
	retry.hidden = true;
	const again = element("div", "again");
	again.append(retry);
	const apart = element("div", "apart");
	apart.append(button("Dismiss", "dismiss", named("Dismiss", item), () => "dismiss"));
	return [...shown, again, apart];
}

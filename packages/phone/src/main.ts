// The phone app's page: Otto's Conversation, the answer Otto is writing, and a composer. Every text said by or to Otto
// goes into the page as text (`textContent`), never as HTML.
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { BANNER_TICK_MS, factoryText } from "./banner.ts";
import { chordUrl, PhoneLink, type PhoneState, SayFailure } from "./client.ts";
import { linkInForeground, reachText } from "./foreground.ts";
import { checkSession, START_URL } from "./session.ts";
import { type LineView, lineView, Outbox, type Said } from "./view.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const conversation = document.querySelector("main") as HTMLElement;
const log = $<HTMLOListElement>("log");
const answer = $<HTMLElement>("answer");
const status = $<HTMLParagraphElement>("status");
const factory = $<HTMLParagraphElement>("factory");
const outbox = $<HTMLOListElement>("outbox");
const form = $<HTMLFormElement>("composer");
const input = $<HTMLTextAreaElement>("input");
const send = $<HTMLButtonElement>("send");
const login = $<HTMLButtonElement>("login");

const said = new Outbox();

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};

const WHO = { owner: "You", otto: "Otto" } as const;

function lineNode(line: LineView): HTMLLIElement {
	const item = element("li", `line ${line.who}`);
	item.dataset.id = line.id;
	item.append(element("span", "who", WHO[line.who]));
	for (const head of line.heads) item.append(element("p", head.kind, head.text));
	if (line.body !== "") item.append(element("p", "text", line.body));
	return item;
}

const FAILED = {
	not_sent: "Not sent",
	unanswered: "Sent, but not answered",
	unconfirmed: "Sent, not confirmed",
} as const;

function saidNode(line: Said): HTMLLIElement {
	const item = element("li", `line owner said ${line.state === "sending" ? "sending" : "failed"} ${line.state}`);
	item.append(element("span", "who", WHO.owner));
	item.append(element("p", "text", line.text));
	if (line.state !== "sending") {
		const why = line.error ?? "Otto didn't take it";
		item.append(element("p", "error", `${FAILED[line.state]}: ${why}`));
		if (line.state === "unconfirmed") {
			item.append(
				element(
					"p",
					"note",
					"Otto may have it and may still answer it. Check the Conversation before saying it again.",
				),
			);
		}
		const actions = element("div", "actions");
		// Only where Otto surely doesn't have the line to answer: an unconfirmed one may still be answered.
		if (Outbox.canSendAgain(line.state)) {
			const retry = element("button", "retry", "Send again");
			retry.type = "button";
			retry.addEventListener("click", () => {
				const text = said.remove(line.id);
				if (text !== undefined) void say(text);
			});
			actions.append(retry);
		}
		const dismiss = element("button", "dismiss", "Dismiss");
		dismiss.type = "button";
		dismiss.addEventListener("click", () => {
			said.remove(line.id);
			render();
		});
		actions.append(dismiss);
		item.append(actions);
	} else {
		item.append(element("p", "note", "Sending…"));
	}
	return item;
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Whether the Conversation is scrolled to its end: new lines keep it there, else they leave the owner where they read. */
const atEnd = () => conversation.clientHeight + conversation.scrollTop >= conversation.scrollHeight - 48;
const toEnd = () => conversation.scrollTo({ top: conversation.scrollHeight });

let rendered = new Map<string, string>();

function render(state: PhoneState = phone.state): void {
	const follow = atEnd();
	said.sync(state.entries);
	// Lines are kept by id: a line already drawn is drawn again only if it changed.
	const next = new Map<string, string>();
	const nodes: HTMLLIElement[] = [];
	for (const entry of state.entries) {
		next.set(entry.id, entry.text);
		const old =
			rendered.get(entry.id) === entry.text
				? log.querySelector<HTMLLIElement>(`[data-id="${CSS.escape(entry.id)}"]`)
				: null;
		nodes.push(old ?? lineNode(lineView(entry)));
	}
	log.replaceChildren(...nodes);
	rendered = next;

	const writing = state.answering && state.answer !== "";
	answer.replaceChildren(...(writing ? [lineNode(lineView({ id: "answer", who: "otto", text: state.answer }))] : []));
	answer.hidden = !state.answering;
	answer.setAttribute("aria-busy", String(state.answering));
	if (state.answering && !writing) answer.replaceChildren(element("p", "note", "Otto is answering…"));

	outbox.replaceChildren(...said.said.map(saidNode));
	status.textContent = reachText(state, time);
	status.hidden = state.reach === "up";
	login.hidden = state.reach !== "logged_out";
	showFactory(state);
	// Not linked, the lines shown are the last the phone had, not live ones: the page shows them as such.
	document.body.dataset.reach = state.reach;
	log.setAttribute("aria-busy", String(state.reach !== "up"));
	// Otto can't take a line now: the composer doesn't send (a line sent anyway fails as not sent).
	send.disabled = state.reach !== "up";
	if (follow) toEnd();
}

// The factory banner: its age is worded from the Snapshot's stamp on the phone's clock, so while it shows, the page words
// it again every few seconds (a page timer; Otto's side never ticks).
let factoryTick: ReturnType<typeof setInterval> | undefined;
function showFactory(state: PhoneState = phone.state): void {
	const text = factoryText(state, Date.now());
	if (factory.textContent !== text) factory.textContent = text;
	factory.hidden = text === "";
	if (text === "") {
		clearInterval(factoryTick);
		factoryTick = undefined;
	} else factoryTick ??= setInterval(() => showFactory(), BANNER_TICK_MS);
}

async function say(text: string): Promise<void> {
	const id = said.saying(text, phone.state.entries);
	render();
	try {
		await phone.say(text);
		said.answered(id);
	} catch (error) {
		said.sync(phone.state.entries);
		const outcome = error instanceof SayFailure ? error.outcome : "unconfirmed";
		said.failed(id, error instanceof Error ? error.message : String(error), outcome);
	}
	render();
}

// The owner's login ended: on their tap (not on its own, which would surprise an app brought back from the background),
// the whole app goes to its start URL. Access sends it through its login (GitHub or a one-time PIN) and back to the
// start URL, in the app's scope, where the page loads afresh and links.
login.addEventListener("click", () => location.assign(START_URL));

form.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = input.value.trim();
	if (text === "") return;
	input.value = "";
	fit();
	void say(text);
});
// Enter sends on a keyboard with Shift for a new line; a phone's return key adds a line, and the button sends.
input.addEventListener("keydown", (event) => {
	if (event.key === "Enter" && !event.shiftKey && !event.isComposing && matchMedia("(pointer: fine)").matches) {
		event.preventDefault();
		form.requestSubmit();
	}
});

/** The composer grows with its text, up to a few lines. */
function fit(): void {
	input.style.height = "auto";
	input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}
input.addEventListener("input", fit);

// The app's shell follows the visual viewport: where the browser shrinks only that for the on-screen keyboard (and may
// scroll the page under it, as iOS does), the shell shrinks and moves with it, so the composer stays above the keyboard.
const viewport = window.visualViewport;
if (viewport) {
	const fitViewport = () => {
		const follow = atEnd();
		const root = document.documentElement.style;
		root.setProperty("--visible-height", `${viewport.height}px`);
		root.setProperty("--visible-top", `${viewport.offsetTop}px`);
		if (follow) toEnd();
	};
	viewport.addEventListener("resize", fitViewport);
	viewport.addEventListener("scroll", fitViewport);
	fitViewport();
}

const phone = new PhoneLink({
	dial: () => {
		const socket = new WebSocket(chordUrl(location));
		return webSocketLink(socket as unknown as WebSocketLike);
	},
	onChange: (state) => render(state),
	onError: (error) => console.error("otto: chord", error),
	// After a drop: has the owner's Access login ended, or can't Otto be reached?
	session: () => checkSession(),
});
render();
// Linked only while the app is in the foreground: the object hibernates while it is in the background.
linkInForeground(phone, { document, window });
void phone.start();

// The phone app's page: Otto's Conversation, the answer Otto is writing, the output of the tools it runs, and a
// composer. Every text said by or to Otto, or written by a tool, goes into the page as text (`textContent`), never as
// HTML; a link Otto writes is an `<a>` made here, its label text too.
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { needsYouUrl } from "@otto/core/conversation";
import { BANNER_TICK_MS, factoryText } from "./banner.ts";
import { chordUrl, PhoneLink, type PhoneState, SayFailure } from "./client.ts";
import { deepLinkAction, deepLinkOf, deepLinkText, withoutDeepLink } from "./deeplink.ts";
import { fitBodies, keepSource } from "./fit.ts";
import { linkInForeground, reachText } from "./foreground.ts";
import { drawnParts } from "./links.ts";
import { isIos, type NotificationState, notificationState, notificationText } from "./notify.ts";
import { checkSession, START_URL } from "./session.ts";
import { bodyParts, type LineView, lineView, Outbox, type Said, toolViews } from "./view.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const heading = document.querySelector("h1") as HTMLElement;
const conversation = document.querySelector("main") as HTMLElement;
const log = $<HTMLOListElement>("log");
const answer = $<HTMLElement>("answer");
const tools = $<HTMLOListElement>("tools");
const status = $<HTMLParagraphElement>("status");
const factory = $<HTMLParagraphElement>("factory");
const outbox = $<HTMLOListElement>("outbox");
const form = $<HTMLFormElement>("composer");
const input = $<HTMLTextAreaElement>("input");
const send = $<HTMLButtonElement>("send");
const login = $<HTMLButtonElement>("login");
const notifications = $<HTMLElement>("notifications");
const notificationsText = $<HTMLParagraphElement>("notifications-text");
const notificationsOn = $<HTMLButtonElement>("notifications-on");
const opened = $<HTMLParagraphElement>("opened");

const said = new Outbox();

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};

const YOU = "You";

/** Draw a line with Otto's current `name`; `writing` means it is still streaming. */
function lineNode(line: LineView, name: string, writing = false): HTMLLIElement {
	const item = element("li", `line ${line.who}`);
	item.dataset.id = line.id;
	if (line.id === marked) mark(item);
	item.append(element("span", "who", line.who === "owner" ? YOU : name));
	for (const head of line.heads) item.append(element("p", head.kind, head.text));
	if (line.body !== "") item.append(bodyNode(line, writing));
	return item;
}

/** A line's body: text as written, and Otto's links as their labels, each opening outside the app. */
function bodyNode(line: LineView, writing: boolean): HTMLParagraphElement {
	const body = element("p", "text");
	const parts = drawnParts(bodyParts(line, writing));
	for (const [i, { text, url, plain }] of parts.entries()) {
		if (url === undefined) {
			// Before a link or a plain mark, in an element of its own: `fitBodies` may have to keep room after it.
			body.append(plain || i < parts.length - 1 ? element("span", plain ? "plain" : "piece", text) : text);
			continue;
		}
		const link = element("a", "link", text);
		link.href = url;
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		body.append(link);
	}
	keepSource(body, line.body);
	return body;
}

const FAILED = {
	not_sent: "Not sent",
	unanswered: "Sent, but not answered",
	unconfirmed: "Sent, not confirmed",
} as const;

function saidNode(line: Said): HTMLLIElement {
	const item = element("li", `line owner said ${line.state === "sending" ? "sending" : "failed"} ${line.state}`);
	item.append(element("span", "who", YOU));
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

/**
 * Draws the running tools: a tool already drawn is updated in place, its output kept at its end unless the owner
 * scrolled up in it.
 */
function renderTools(state: PhoneState): void {
	const views = toolViews(state);
	while (tools.children.length > views.length) tools.lastElementChild?.remove();
	for (const [i, { title, output }] of views.entries()) {
		let item = tools.children[i];
		if (item?.firstElementChild?.textContent !== title) {
			const fresh = element("li", "line otto tool");
			fresh.append(element("span", "who", title), element("pre", "output"));
			if (item === undefined) tools.append(fresh);
			else item.replaceWith(fresh);
			item = fresh;
		}
		const pre = item.lastElementChild as HTMLPreElement;
		if (pre.textContent === output) continue;
		const follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 16;
		pre.textContent = output;
		if (follow) pre.scrollTop = pre.scrollHeight;
	}
}

/** The bodies of Otto's lines in `within`, which the Markdown font draws. */
const ottoBodies = (within: ParentNode) => within.querySelectorAll<HTMLElement>(".line.otto > .text");
/** Fits every line again, keeping the Conversation at its end: the page's width changed, or the font loaded. */
function refit(): void {
	const follow = atEnd();
	fitBodies(ottoBodies(log));
	fitBodies(ottoBodies(answer), true);
	if (pinned !== undefined) toMarked();
	else if (follow) toEnd();
}
window.addEventListener("resize", refit);
// Asked for here, not awaited as a `loadingdone` event: WebKit doesn't always send one. Without the font, nothing to fit.
document.fonts.load('1rem "Geist Markdown"').then(refit, () => {});

let rendered = new Map<string, string>();
/** Otto's name as the header and the lines drawn say it. */
let named = heading.textContent;

/** Says Otto's name in the header and on the lines already drawn, when it changed. */
function showName(name: string): void {
	if (name === named) return;
	named = name;
	heading.textContent = name;
	for (const who of log.querySelectorAll(".line.otto > .who")) who.textContent = name;
}

// The app opened at a Needs you (`/?needs-you=<id>`, a notification's tap, also through Access's login and back): once
// the Conversation is live, its line is marked and scrolled to, or the page says why it can't be. The ID stays in the
// URL until then, so a reload or a login on the way keeps it; used, it leaves the URL.
let opening = deepLinkOf(location.href);
/** The line of the Needs you the app opened at, marked. */
let marked: string | undefined;
/**
 * The marked line, kept with its top (the decision) in view while lines still arrive around it, until the owner
 * scrolls, touches the Conversation or types.
 */
let pinned: string | undefined;
const unpin = () => {
	pinned = undefined;
};
for (const event of ["wheel", "touchstart", "keydown"] as const) {
	conversation.addEventListener(event, unpin, { passive: true });
}
input.addEventListener("focus", unpin);

/** Scrolls the pinned line's top, where the decision is, to the top of the view: a long Needs you may be taller. */
function toMarked(): void {
	if (pinned === undefined) return;
	log.querySelector<HTMLLIElement>(`[data-id="${CSS.escape(pinned)}"]`)?.scrollIntoView({ block: "start" });
}

function mark(item: HTMLLIElement): void {
	item.classList.add("marked");
	item.setAttribute("aria-current", "true");
}

/** Uses the deep link, if any, once the Conversation can say where its Needs you is. */
function openAt(state: PhoneState): void {
	if (opening === undefined) return;
	const id = opening;
	const action = deepLinkAction(id, { live: state.reach === "up", entries: state.entries, open: state.needsYou });
	if (action.kind === "wait") return;
	opening = undefined;
	history.replaceState(history.state, "", withoutDeepLink(location.href));
	opened.textContent = deepLinkText(id, action);
	opened.hidden = opened.textContent === "";
	if (action.kind !== "line") {
		toEnd();
		return;
	}
	marked = action.lineId;
	pinned = marked;
	const item = log.querySelector<HTMLLIElement>(`[data-id="${CSS.escape(marked)}"]`);
	if (item === null) return;
	mark(item);
	toMarked();
}

function render(state: PhoneState = phone.state): void {
	const follow = atEnd();
	said.sync(state.entries);
	showName(state.name);
	// Lines are kept by id: a line already drawn is drawn again only if it changed.
	const next = new Map<string, string>();
	const nodes: HTMLLIElement[] = [];
	const drawn: HTMLLIElement[] = [];
	for (const entry of state.entries) {
		next.set(entry.id, entry.text);
		const old =
			rendered.get(entry.id) === entry.text
				? log.querySelector<HTMLLIElement>(`[data-id="${CSS.escape(entry.id)}"]`)
				: null;
		const node = old ?? lineNode(lineView(entry), state.name);
		if (old === null) drawn.push(node);
		nodes.push(node);
	}
	// Only when a line changed: taking a line out and back, as Otto's answer grows, would lose a tap or the focus on its link.
	if (nodes.length !== log.children.length || nodes.some((node, i) => node !== log.children[i])) {
		log.replaceChildren(...nodes);
	}
	for (const node of drawn) fitBodies(ottoBodies(node));
	rendered = next;

	const writing = state.answering && state.answer !== "";
	answer.replaceChildren(
		...(writing ? [lineNode(lineView({ id: "answer", who: "otto", text: state.answer }), state.name, true)] : []),
	);
	answer.hidden = !state.answering;
	answer.setAttribute("aria-busy", String(state.answering));
	if (state.answering && !writing) answer.replaceChildren(element("p", "note", `${state.name} is answering…`));
	fitBodies(ottoBodies(answer), true);

	renderTools(state);

	outbox.replaceChildren(...said.said.map(saidNode));
	status.textContent = reachText(state, time);
	status.hidden = state.reach === "up";
	login.hidden = state.reach !== "logged_out";
	showFactory(state);
	showNotifications(state);
	// Not linked, the lines shown are the last the phone had, not live ones: the page shows them as such.
	document.body.dataset.reach = state.reach;
	log.setAttribute("aria-busy", String(state.reach !== "up"));
	// Otto can't take a line now: the composer doesn't send (a line sent anyway fails as not sent).
	send.disabled = state.reach !== "up";
	if (pinned !== undefined) toMarked();
	else if (follow) toEnd();
	openAt(state);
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

// Otto's notifications. The service worker (`/sw.js`) shows each push; the page turns them on: permission, a push
// subscription with Otto's VAPID key, given to Otto over its `Push` contract, and a confirmation push.
const supportsPush = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const worker = supportsPush ? navigator.serviceWorker.register("/sw.js", { scope: "/" }) : undefined;
/** Why the service worker didn't register, if it didn't: notifications can't be turned on here, and nothing asks again. */
let workerFailed: string | undefined;
worker?.catch((error) => {
	console.error("otto: service worker", error);
	workerFailed = error instanceof Error ? error.message : String(error);
	showNotifications();
});
/**
 * This browser's push subscription, as Otto keeps it: none here; held here, not yet asked of Otto; kept by Otto; or
 * held here but not kept by Otto (dropped as gone, say), which can't get Otto's pushes. Only `kept` is "on": another
 * device's subscription doesn't make this one on.
 */
let here: "none" | "unknown" | "kept" | "dropped" = "unknown";
/**
 * What `here` was last asked of Otto for: this link (`since` changes each time Otto becomes reachable) and Otto's kept
 * subscriptions (`membership` changes whenever one is kept or dropped). Asked once per change, never again from the
 * render that a read ends with, so a read that fails doesn't start another.
 */
let askedFor = "";
/** Counts reads, so only the latest one sets `here`. */
let reads = 0;
/** While turning on: the button waits; or why the last try failed. */
let turningOn = false;
let turnOnError = "";

const notificationFacts = (state: PhoneState) => ({
	supportsPush,
	standalone:
		(navigator as Navigator & { standalone?: boolean }).standalone === true ||
		matchMedia("(display-mode: standalone)").matches,
	ios: isIos(navigator.userAgent, navigator.maxTouchPoints),
	permission: supportsPush ? Notification.permission : ("default" as const),
	subscribed: here === "kept" && state.push?.subscribed === true,
});

function showNotifications(state: PhoneState = phone.state): void {
	if (workerFailed !== undefined) {
		notifications.hidden = false;
		notifications.dataset.state = "failed";
		notificationsOn.hidden = true;
		const text = `Notifications can't be turned on here: Otto's service worker didn't load (${workerFailed}).`;
		if (notificationsText.textContent !== text) notificationsText.textContent = text;
		return;
	}
	const shown: NotificationState = notificationState(notificationFacts(state));
	// Turning on, or saying they are on, needs Otto's word: until the phone has linked once, nothing shows for those.
	const known = state.push !== undefined && state.push.publicKey !== "" && here !== "unknown";
	// Not while turning on: its end asks again (see `turnOn`), with whatever changed meanwhile.
	if (state.reach === "up" && state.push !== undefined && !turningOn) {
		const key = `${state.since}|${state.push.membership}`;
		if (askedFor !== key) {
			askedFor = key;
			void readSubscription();
		}
	}
	const hidden = (shown === "off" || shown === "on") && !known;
	notifications.hidden = hidden;
	notifications.dataset.state = shown;
	notificationsOn.hidden = shown !== "off";
	notificationsOn.disabled = turningOn || state.reach !== "up";
	const text = shown === "off" && turnOnError !== "" ? turnOnError : notificationText(shown);
	if (notificationsText.textContent !== text) notificationsText.textContent = text;
}

/**
 * Reads whether this browser holds a push subscription and, while linked, whether Otto keeps it, then shows the
 * notifications' state again. Unlinked, a subscription held here stays as Otto last said. A read that fails leaves
 * `here` as it was: the next link or change of Otto's subscriptions asks again.
 */
async function readSubscription(): Promise<void> {
	if (worker === undefined || workerFailed !== undefined) return;
	const read = ++reads;
	try {
		const subscription = await (await worker).pushManager.getSubscription();
		let next = here;
		if (subscription === null) next = "none";
		else if (phone.state.reach === "up") next = (await phone.keepsPush(subscription.endpoint)) ? "kept" : "dropped";
		else if (here === "none") next = "unknown";
		if (read === reads && !turningOn) here = next;
	} catch (error) {
		console.error("otto: notifications", error);
	}
	showNotifications();
}

/** The VAPID key as `applicationServerKey` takes it: its bytes, from base64url. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
	const base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
	return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
}

const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array) =>
	a != null && a.byteLength === b.byteLength && new Uint8Array(a).every((byte, i) => byte === b[i]);

async function turnOn(permission: Promise<NotificationPermission>): Promise<void> {
	turningOn = true;
	turnOnError = "";
	showNotifications();
	try {
		if ((await permission) !== "granted" || worker === undefined) return;
		const publicKey = phone.state.push?.publicKey ?? "";
		if (publicKey === "") throw new Error("Otto can't be reached");
		const key = keyBytes(publicKey);
		const { pushManager } = await worker;
		let subscription = await pushManager.getSubscription();
		// Replaced: one made with another key (Otto's storage started over), which can't get Otto's pushes, and one Otto
		// dropped (its push service said it is gone), whose endpoint would only be dropped again. A new one has a new
		// endpoint.
		const dropped = subscription !== null && !(await phone.keepsPush(subscription.endpoint));
		if (subscription !== null && (dropped || !sameKey(subscription.options.applicationServerKey, key))) {
			await subscription.unsubscribe();
			subscription = null;
		}
		subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
		const { endpoint, keys } = subscription.toJSON();
		if (endpoint === undefined || keys?.p256dh === undefined || keys.auth === undefined) {
			throw new Error("the browser gave no subscription keys");
		}
		await phone.turnOnPush({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
		// Otto may already have dropped it (its confirmation answered 410, say): "on" only if Otto keeps it now.
		const kept = await phone.keepsPush(endpoint);
		reads += 1;
		here = kept ? "kept" : "dropped";
	} catch (error) {
		console.error("otto: notifications", error);
		turnOnError = `Notifications couldn't be turned on: ${error instanceof Error ? error.message : String(error)}`;
	} finally {
		turningOn = false;
		// Whatever Otto's subscriptions did meanwhile, ask again about this browser's: a read begun while turning on was
		// set aside, and a change seen then started none.
		askedFor = "";
		showNotifications();
	}
}

// Permission is asked in the tap itself, before anything is awaited: iOS asks only from a user gesture.
notificationsOn.addEventListener("click", () => {
	if (!supportsPush || turningOn) return;
	void turnOn(Notification.requestPermission());
});
// Permission may change in the settings while the app is away: read it all again when it is shown.
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") void readSubscription();
});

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
// A deep link not used yet goes through the login with the app, in its URL.
login.addEventListener("click", () => location.assign(opening === undefined ? START_URL : needsYouUrl(opening)));
// What the page said about the Needs you it opened at goes once read: a tap on it, or the owner's next line.
opened.addEventListener("click", () => {
	opened.hidden = true;
});

form.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = input.value.trim();
	if (text === "") return;
	input.value = "";
	opened.hidden = true;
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
		if (pinned !== undefined) toMarked();
		else if (follow) toEnd();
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
void readSubscription();
// Linked only while the app is in the foreground: the object hibernates while it is in the background.
linkInForeground(phone, { document, window });
void phone.start();

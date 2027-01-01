// The phone app's page: Otto's Conversation, the answer Otto is writing, the output of the tools it runs, and a
// composer. Every text said by or to Otto, or written by a tool, goes into the page as text (`textContent`), never as
// HTML; a link Otto writes is an `<a>` made here, its label text too.
import { type WebSocketLike, webSocketLink } from "@earendil-works/chord";
import { needsYouUrl } from "@otto/core/conversation";
import { newsOf, type Panel, panelOf } from "./activity.ts";
import { drawGroups } from "./activity-panel.ts";
import { Answers, type Choice, type Controls, controlsOf, lineControls } from "./answers.ts";
import { type Attached, Attachment } from "./attach.ts";
import { BANNER_TICK_MS, factoryText } from "./banner.ts";
import { AnswerFailure, chordUrl, type OpenNeedsYou, PhoneLink, type PhoneState, SayFailure } from "./client.ts";
import { controlsIn, drawControls, reveal } from "./controls.ts";
import { deepLinkAction, deepLinkOf, deepLinkText, withoutDeepLink } from "./deeplink.ts";
import { fitBodies, keepSource } from "./fit.ts";
import { linkInForeground, reachText } from "./foreground.ts";
import { refusalOf } from "./image.ts";
import { drawnParts } from "./links.ts";
import { isIos, type NotificationState, notificationState, notificationText } from "./notify.ts";
import { DismissAll, pickerEntries, pickerText, type Suggestion, step, suggestionsFor } from "./picker.ts";
import { Pictures } from "./pictures.ts";
import { checkSession, START_URL } from "./session.ts";
import { SettingsScreen } from "./settings.ts";
import { showTimesOnSwipe } from "./swipe.ts";
import { clockIn, type DayStart, zoneNow } from "./times.ts";
import { bodyParts, type LineView, lineView, Outbox, type Said, toolViews, visible } from "./view.ts";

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
const openedControls = $<HTMLElement>("opened-controls");
const answered = $<HTMLParagraphElement>("answered");
const suggestions = $<HTMLElement>("suggestions");
const suggested = $<HTMLParagraphElement>("suggested");
const answerOne = $<HTMLButtonElement>("answer-one");
const answerCount = $<HTMLElement>("answer-count");
const picker = $<HTMLDialogElement>("picker");
const pickerSays = $<HTMLParagraphElement>("picker-text");
const pickerList = $<HTMLUListElement>("picker-list");
const pickerItem = $<HTMLElement>("picker-item");
const pickerBack = $<HTMLButtonElement>("picker-back");
const pickerClose = $<HTMLButtonElement>("picker-close");
const pickerAnswered = $<HTMLParagraphElement>("picker-answered");
const dismissAll = $<HTMLButtonElement>("dismiss-all");
const dismissAllKept = $<HTMLButtonElement>("dismiss-all-kept");
const dismissAllDialog = $<HTMLDialogElement>("dismiss-all-dialog");
const dismissAllSays = $<HTMLParagraphElement>("dismiss-all-text");
const dismissAllAnswered = $<HTMLParagraphElement>("dismiss-all-answered");
const dismissAllSend = $<HTMLButtonElement>("dismiss-all-send");
const dismissAllLeave = $<HTMLButtonElement>("dismiss-all-leave");
const activity = $<HTMLDialogElement>("activity");
const activityOpen = $<HTMLButtonElement>("activity-open");
const activityClose = $<HTMLButtonElement>("activity-close");
const activityState = $<HTMLParagraphElement>("activity-state");
const activityAge = $<HTMLParagraphElement>("activity-age");
const activityNews = $<HTMLParagraphElement>("activity-news");
const activityNeedsYou = $<HTMLButtonElement>("activity-needs-you");
const activityGroups = $<HTMLElement>("activity-groups");
const clockIcon = $<HTMLTemplateElement>("clock-icon");

const said = new Outbox<Attached>();
const answers = new Answers();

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
	if (line.at !== undefined) item.append(...timeNodes(item, line.id, line.at));
	for (const head of line.heads) item.append(element("p", head.kind, head.text));
	if (line.image !== undefined) item.append(pictures.frame(line.image));
	if (line.body !== "") item.append(bodyNode(line, writing));
	return item;
}

/** Words the lines' times where the owner is now. */
let clock = clockIn(zoneNow());
/** The lines whose exact date and time the owner has shown: kept when one is drawn again. */
const timesShown = new Set<string>();

/**
 * When the line `id`, drawn as `item`, was recorded, and the control that shows its exact date and time. A screen reader
 * gets the exact one whether it shows or not. `app.css` decides where the compact one shows; neither adds any height. The
 * last one is what a swipe shows beside the line.
 */
function timeNodes(item: HTMLLIElement, id: string, at: number): HTMLElement[] {
	const { datetime, short, exact } = clock.time(at);
	const when = element("time", "when");
	when.dateTime = datetime;
	when.id = `when-${id}`;
	const compact = element("span", "short", short);
	compact.setAttribute("aria-hidden", "true");
	when.append(compact, element("span", "exact", exact));
	const toggle = element("button", "show-time");
	toggle.type = "button";
	toggle.setAttribute("aria-label", "Show timestamp");
	toggle.setAttribute("aria-describedby", when.id);
	toggle.append(clockIcon.content.cloneNode(true));
	const show = (shown: boolean) => {
		item.classList.toggle("time-shown", shown);
		toggle.setAttribute("aria-pressed", String(shown));
	};
	show(timesShown.has(id));
	toggle.addEventListener("click", () => {
		if (!timesShown.delete(id)) timesShown.add(id);
		show(timesShown.has(id));
	});
	const arrived = element("span", "arrived");
	arrived.setAttribute("aria-hidden", "true");
	arrived.append(element("span", "", short));
	item.classList.add("timed");
	return [when, toggle, arrived];
}

/** The dividers drawn, each by the line it is above: kept while that line starts a day. */
let dividers = new Map<string, HTMLLIElement>();

function dividerNode(line: string, { day, label }: DayStart): HTMLLIElement {
	const node = dividers.get(line) ?? element("li", "day");
	const date = node.querySelector("time") ?? node.appendChild(element("time", ""));
	if (date.dateTime !== day) date.dateTime = day;
	if (date.textContent !== label) date.textContent = label;
	return node;
}

/** At the next local midnight, what is "Today" is worded again. */
let midnight: ReturnType<typeof setTimeout> | undefined;
function wordDaysAtMidnight(now: Date): void {
	clearTimeout(midnight);
	const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
	midnight = setTimeout(() => render(), next.getTime() - now.getTime() + 1_000);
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
	refused: "Not taken",
	model_cannot_see: "Not taken",
} as const;

function saidNode(line: Said<Attached>): HTMLLIElement {
	const item = element("li", `line owner said ${line.state === "sending" ? "sending" : "failed"} ${line.state}`);
	item.append(element("span", "who", YOU));
	if (line.image !== undefined) {
		const picture = element("div", "picture");
		picture.append(line.image.picture);
		item.append(picture);
	}
	if (line.text !== "") item.append(element("p", "text", line.text));
	if (line.state !== "sending") {
		const why = line.error ?? "Otto didn't take it";
		item.append(element("p", "error", `${FAILED[line.state]}: ${why}`));
		if (line.state === "unconfirmed") {
			item.append(
				element(
					"p",
					"note",
					line.image === undefined
						? "Otto may have it and may still answer it. Check the Conversation before saying it again."
						: "Otto may have it and may still answer it. Sending it again won't say it twice.",
				),
			);
		}
		const actions = element("div", "actions");
		// A line of text only where Otto surely doesn't have it to answer: an unconfirmed one may still be answered.
		if (Outbox.canSendAgain(line.state, line.image !== undefined)) {
			const retry = element("button", "retry", "Send again");
			retry.type = "button";
			retry.addEventListener("click", () => {
				if (line.image !== undefined) {
					void sendImage(line.id, said.sayingAgain(line.id));
					return;
				}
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
/** The marked line: the one of the Needs you the app opened at, or of the decision last opened from the panel. */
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
showTimesOnSwipe(conversation, $("lines"));

const lineOf = (id: string) => log.querySelector<HTMLLIElement>(`[data-id="${CSS.escape(id)}"]`);

/** Scrolls to the pinned line, with an answer button in view. */
function toMarked(): void {
	const item = pinned === undefined ? null : lineOf(pinned);
	if (item !== null) reveal(conversation, item);
}

function mark(item: HTMLLIElement): void {
	item.classList.add("marked");
	item.setAttribute("aria-current", "true");
}

/** Marks the line `id` in place of the one marked before, scrolls to it and gives it the focus. */
function goTo(id: string): void {
	const item = lineOf(id);
	if (item === null) return;
	const before = marked === undefined ? null : lineOf(marked);
	before?.classList.remove("marked");
	before?.removeAttribute("aria-current");
	marked = id;
	pinned = id;
	mark(item);
	// Focused by the page, not by Tab.
	item.tabIndex = -1;
	item.focus({ preventScroll: true });
	toMarked();
}

/** Uses the deep link, if any, once the Conversation can say where its Needs you is. */
function openAt(state: PhoneState): void {
	if (opening === undefined) return;
	const id = opening;
	const action = deepLinkAction(id, {
		live: state.reach === "up",
		entries: state.entries,
		open: state.needsYou,
		closed: answers.closed(id),
	});
	if (action.kind === "wait") return;
	opening = undefined;
	history.replaceState(history.state, "", withoutDeepLink(location.href));
	opened.textContent = deepLinkText(id, action);
	opened.hidden = opened.textContent === "";
	if (action.kind !== "line") {
		toEnd();
		if (action.kind !== "older") return;
		landed = id;
		drawLanded(state);
		const controls = controlsIn(openedControls);
		if (controls === null) return;
		reveal(openedControls, controls);
		controls.focus({ preventScroll: true });
		return;
	}
	marked = action.lineId;
	pinned = marked;
	const item = lineOf(marked);
	if (item === null) return;
	mark(item);
	toMarked();
	controlsIn(item)?.focus({ preventScroll: true });
}

/** The Needs you the app opened at whose line is older than the lines shown: its controls show under the header. */
let landed: string | undefined;

function drawLanded(state: PhoneState): Controls | undefined {
	const { needsYou: open } = state;
	const controls = landed === undefined ? undefined : controlsOf(landed, { open }, answers.of(landed));
	drawControls(openedControls, controls, { up: state.reach === "up", reasoning: true, ...acts });
	openedControls.hidden = controls === undefined;
	// Closed since the page said it was still open.
	if (landed !== undefined && controls !== undefined && !("item" in controls)) {
		const text = `Needs you ${landed} is older than the lines shown here.`;
		if (opened.textContent !== text) opened.textContent = text;
	}
	return controls;
}

/** What the page said about the Needs you it opened at goes, unless its controls there can still answer it. */
function dismissOpened(): void {
	if (openedControls.querySelector("button") !== null) return;
	opened.hidden = true;
	landed = undefined;
	drawLanded(phone.state);
}

/** What was last said of what became of each Needs you, and the decision it is about, kept once it is no longer open. */
const told = new Map<string, { readonly status: string; readonly decision: string }>();

/** Tells a screen reader what changed since the last render; what a Needs you shows when first drawn is no change. */
function announce(shown: readonly Controls[]): void {
	const news: string[] = [];
	for (const controls of shown) {
		// Otto is about to say how it was closed: that is the news.
		if (controls.state === "closed") continue;
		const last = told.get(controls.id);
		const decision = "item" in controls ? controls.item.decision : (last?.decision ?? controls.id);
		if (last?.status === controls.status) continue;
		told.set(controls.id, { status: controls.status, decision });
		if (last !== undefined && controls.status !== "") news.push(visible(`${controls.status} Needs you: ${decision}`));
	}
	// Behind the open picker, a screen reader hears nothing of the page.
	if (news.length > 0) (picker.open ? pickerAnswered : answered).textContent = news.join("\n");
}

/** The Needs you picked in the open picker, whose controls it shows; undefined while it shows the list. */
let picked: string | undefined;

/** The picker's entries drawn, by their Needs you: kept as the list changes, so the keyboard's focus is too. */
const pickerNodes = new Map<string, HTMLLIElement>();

function pickerNode(id: string): HTMLLIElement {
	const known = pickerNodes.get(id);
	if (known !== undefined) return known;
	const button = element("button", "entry");
	button.type = "button";
	button.append(element("span", "decision"), element("span", "about"));
	button.addEventListener("click", () => {
		picked = id;
		render();
		picker.scrollTop = 0;
		controlsIn(pickerItem)?.focus({ preventScroll: true });
	});
	const node = element("li", "");
	node.append(button);
	pickerNodes.set(id, node);
	return node;
}

const entryButtons = () => [...pickerList.querySelectorAll("button")];

/** Draws the composer's "Answer" button and, while it is open, the picker; gives the controls the picker shows. */
function drawPicker(state: PhoneState): Controls | undefined {
	const { needsYou: open } = state;
	const up = state.reach === "up";
	const entries = open === undefined ? undefined : pickerEntries(open, answers, Date.now());
	const count = entries?.length ?? 0;
	const hadFocus = document.activeElement === answerOne;
	// Not confirmed, a "Dismiss all" stays within reach, though nothing may be left open.
	const unconfirmed = dismissingAll?.unconfirmed === true || [...keptDismissals].some((each) => each.unconfirmed);
	answerCount.textContent = `(${count})${unconfirmed ? " · not confirmed" : ""}`;
	answerOne.classList.toggle("unconfirmed", unconfirmed);
	answerOne.hidden = count === 0 && !unconfirmed;
	if (hadFocus && answerOne.hidden) input.focus();
	if (!picker.open) return undefined;

	const controls = picked === undefined ? undefined : controlsOf(picked, { open }, answers.of(picked));
	const listed = picked === undefined;
	const text = listed
		? pickerText(entries, up)
		: up
			? ""
			: "Otto can't be reached now, so it can't take an answer or a dismissal.";
	if (pickerSays.textContent !== text) pickerSays.textContent = text;

	const focused = entryButtons().indexOf(document.activeElement as HTMLButtonElement);
	const nodes = (entries ?? []).map((entry) => {
		const node = pickerNode(entry.id);
		for (const part of ["decision", "about"] as const) {
			const shown = node.querySelector(`.${part}`) as HTMLElement;
			if (shown.textContent !== entry[part]) shown.textContent = entry[part];
		}
		return node;
	});
	place(pickerList, nodes);
	pickerList.hidden = !listed;
	const [kept] = keptDismissals;
	const had = [dismissAll, dismissAllKept].find((each) => each === document.activeElement);
	dismissAll.hidden = !listed || count === 0;
	dismissAllKept.hidden = !listed || kept === undefined;
	if (kept !== undefined && dismissAllKept.textContent !== kept.keptText) dismissAllKept.textContent = kept.keptText;
	if (had?.hidden) ([dismissAll, dismissAllKept].find((each) => !each.hidden) ?? pickerClose).focus();
	// The entry with the focus was closed elsewhere: the focus goes to the one now in its place.
	if (listed && focused >= 0 && !pickerList.contains(document.activeElement)) {
		const left = entryButtons();
		(left[Math.min(focused, left.length - 1)] ?? pickerClose).focus();
	}

	drawControls(pickerItem, controls, { up, reasoning: true, ...acts });
	pickerItem.hidden = listed;
	pickerBack.hidden = listed;
	return controls;
}

/** While the picker is open, its ages are worded again as the banner's is. */
let pickerTick: ReturnType<typeof setInterval> | undefined;

/**
 * Puts the caret in the composer as it gets the focus back from the picker. The browser may give it the focus as the
 * picker closes, before `close` is told, but leave the caret in what the picker showed: typing would go nowhere.
 */
const takeCaret = () => input.setSelectionRange(input.selectionStart, input.selectionEnd);

function openPicker(): void {
	if (picker.open) return;
	pickerAnswered.textContent = "";
	input.addEventListener("focus", takeCaret, { once: true });
	picker.showModal();
	render();
	// From the top, even when the first entry is taller than the picker.
	(entryButtons()[0] ?? pickerClose).focus({ preventScroll: true });
	pickerTick = setInterval(() => drawPicker(phone.state), BANNER_TICK_MS);
}
answerOne.addEventListener("click", openPicker);
pickerClose.addEventListener("click", () => picker.close());
pickerBack.addEventListener("click", () => {
	const from = picked;
	picked = undefined;
	render();
	const entry = from === undefined ? undefined : pickerNodes.get(from)?.querySelector("button");
	(entry?.isConnected ? entry : (entryButtons()[0] ?? pickerClose)).focus();
});
// Escape closes it too, as the browser does for any modal dialog.
picker.addEventListener("close", () => {
	clearInterval(pickerTick);
	picked = undefined;
	drawControls(pickerItem, undefined, { up: false, ...acts });
	pickerNodes.clear();
	pickerList.replaceChildren();
	input.focus();
});
pickerList.addEventListener("keydown", (event) => {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	const buttons = entryButtons();
	const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
	if (at < 0) return;
	event.preventDefault();
	buttons[step(at, event.key === "ArrowDown" ? 1 : -1, buttons.length)]?.focus();
});

/** What the open panel shows; undefined while it is closed. */
let panel: Panel | undefined;
/** While the panel is open, its age is worded again, and a view that grew too old is no longer live. */
let activityTick: ReturnType<typeof setInterval> | undefined;

function drawActivity(state: PhoneState = phone.state): void {
	if (!activity.open) return;
	const now = Date.now();
	const next = panelOf(state, now);
	activity.dataset.state = next.state;
	if (activityState.textContent !== next.says) activityState.textContent = next.says;
	if (activityAge.textContent !== next.age) activityAge.textContent = next.age;
	const news = panel === undefined ? "" : newsOf(panel, next);
	if (news !== "") activityNews.textContent = news;
	panel = next;

	const asked = state.needsYou === undefined ? 0 : pickerEntries(state.needsYou, answers, now).length;
	const text = `Otto's own questions: ${asked} Needs you`;
	if (activityNeedsYou.textContent !== text) activityNeedsYou.textContent = text;
	const hadFocus = document.activeElement === activityNeedsYou;
	activityNeedsYou.hidden = asked === 0;
	if (hadFocus && asked === 0) activityClose.focus();

	drawGroups(activityGroups, next, { openLine: openDecision, fallback: activityClose });
}

/** Back in the Conversation, at Otto's line about a decision. */
function openDecision(line: string): void {
	activity.close();
	goTo(line);
}

activityOpen.addEventListener("click", () => {
	if (activity.open) return;
	// A tap doesn't focus a button everywhere, and closing the panel gives the focus back to what had it.
	activityOpen.focus();
	activityNews.textContent = "";
	activity.showModal();
	drawActivity();
	activity.scrollTop = 0;
	activityClose.focus({ preventScroll: true });
	activityTick = setInterval(() => drawActivity(), BANNER_TICK_MS);
});
activityClose.addEventListener("click", () => activity.close());
activityNeedsYou.addEventListener("click", () => {
	activity.close();
	openPicker();
});
// Escape closes it too.
activity.addEventListener("close", () => {
	clearInterval(activityTick);
	panel = undefined;
});

/** Sends the owner's `choice` for `item`, unless an answer to it is on its way or settled. */
async function answerNeedsYou(item: OpenNeedsYou, choice: Choice): Promise<void> {
	if (!answers.begin(item, choice)) return;
	render();
	try {
		answers.settled(item.id, await phone.answer(item.id, choice.answer));
	} catch (error) {
		const outcome = error instanceof AnswerFailure ? error.outcome : "unconfirmed";
		answers.failed(item.id, outcome, error instanceof Error ? error.message : String(error));
	}
	render();
}

/** Dismisses `item`, unless an answer or a dismissal of it is on its way or settled. */
async function dismissNeedsYou(item: OpenNeedsYou): Promise<void> {
	const requestId = answers.beginDismissal(item);
	if (requestId === undefined) return;
	render();
	try {
		const [dismissal] = await phone.dismiss([item.id], requestId);
		if (dismissal === undefined) throw new Error("Otto didn't say what became of it");
		answers.dismissed(item.id, dismissal);
	} catch (error) {
		const outcome = error instanceof AnswerFailure ? error.outcome : "unconfirmed";
		answers.failed(item.id, outcome, error instanceof Error ? error.message : String(error));
	}
	render();
}

/** The "Dismiss all" its dialog shows. */
let dismissingAll: DismissAll | undefined;
/** Those whose dialog was left while on their way or not confirmed, oldest first: kept to be tried again as they are. */
const keptDismissals = new Set<DismissAll>();

function drawDismissAll(state: PhoneState): void {
	if (dismissingAll === undefined || !dismissAllDialog.open) return;
	const { text, send, off, leave } = dismissingAll.view(state.reach === "up");
	if (dismissAllSays.textContent !== text) dismissAllSays.textContent = text;
	if (send !== undefined && dismissAllSend.textContent !== send) dismissAllSend.textContent = send;
	// Not `disabled`, which would drop the keyboard's focus: `sendDismissAll` checks it.
	dismissAllSend.setAttribute("aria-disabled", String(off));
	dismissAllLeave.textContent = leave;
	const hadFocus = document.activeElement === dismissAllSend;
	dismissAllSend.hidden = send === undefined;
	if (hadFocus && dismissAllSend.hidden) dismissAllLeave.focus();
}

/** Asks before dismissing what the picker lists now: one raised from here on isn't part of it. */
function confirmDismissAll(): void {
	if (dismissAllDialog.open) return;
	const open = phone.state.needsYou ?? [];
	const listed = new Set(pickerEntries(open, answers, Date.now()).map(({ id }) => id));
	if (listed.size === 0) return;
	showDismissAll(new DismissAll(open.filter(({ id }) => listed.has(id))));
}

function showDismissAll(all: DismissAll): void {
	dismissingAll = all;
	dismissAllAnswered.textContent = "";
	dismissAllDialog.showModal();
	drawDismissAll(phone.state);
	// Not the button that dismisses, which a stray Enter would press.
	dismissAllLeave.focus();
}

async function sendDismissAll(): Promise<void> {
	const all = dismissingAll;
	if (all === undefined || all.view(phone.state.reach === "up").off || !all.begin()) return;
	const begun = answers.beginDismissals(all.items, all.requestId);
	render();
	try {
		const results = await phone.dismiss(all.ids, all.requestId);
		answers.dismissedTogether(results);
		all.settled(results);
	} catch (error) {
		const outcome = error instanceof AnswerFailure ? error.outcome : "unconfirmed";
		const why = error instanceof Error ? error.message : String(error);
		for (const id of begun) answers.failed(id, outcome, why);
		all.failed(outcome, why);
	}
	// Left meanwhile: said where the owner is now.
	const left = dismissingAll !== all || !dismissAllDialog.open;
	if (!all.unconfirmed) keptDismissals.delete(all);
	render();
	if (!left) return;
	const { text } = all.view(true);
	if (dismissAllDialog.open) {
		// Another's confirmation: beside its own text, and after what was said there of any other.
		dismissAllAnswered.textContent = [dismissAllAnswered.textContent, text].filter(Boolean).join("\n");
	} else (picker.open ? pickerAnswered : answered).textContent = text;
}
dismissAll.addEventListener("click", confirmDismissAll);
dismissAllKept.addEventListener("click", () => {
	const [kept] = keptDismissals;
	if (kept === undefined || dismissAllDialog.open) return;
	keptDismissals.delete(kept);
	showDismissAll(kept);
});
dismissAllSend.addEventListener("click", () => void sendDismissAll());
dismissAllLeave.addEventListener("click", () => dismissAllDialog.close());
// Escape closes it too: before it is sent, that changes nothing.
dismissAllDialog.addEventListener("close", () => {
	const all = dismissingAll;
	dismissingAll = undefined;
	const keep = all !== undefined && (all.sending || all.unconfirmed);
	if (keep) keptDismissals.add(all);
	drawPicker(phone.state);
	const back = [keep ? dismissAllKept : dismissAll, dismissAll, dismissAllKept].find((each) => !each.hidden);
	(back ?? entryButtons()[0] ?? pickerClose).focus();
});

/** What a Needs you's controls do, wherever they are drawn. */
const acts = { send: answerNeedsYou, dismiss: dismissNeedsYou };

/** The link and the open items each Needs you was last asked about under: asked again only once either changed. */
const askedUnder = new Map<string, Pick<PhoneState, "since" | "needsYou">>();

/** Asks Otto how each of `ids`, which aren't open, was closed, then shows it. */
async function askHowClosed(state: PhoneState, ids: readonly string[]): Promise<void> {
	if (state.reach !== "up") return;
	const { since, needsYou } = state;
	const asking = ids.filter((id) => {
		const last = askedUnder.get(id);
		return last?.since !== since || last.needsYou !== needsYou;
	});
	if (asking.length === 0) return;
	const under = { since, needsYou };
	for (const id of asking) askedUnder.set(id, under);
	try {
		answers.told(await phone.needsYouStatus(asking));
	} catch (error) {
		console.error("otto: Needs you status", error);
		// The next render asks again.
		for (const id of asking) if (askedUnder.get(id) === under) askedUnder.delete(id);
		return;
	}
	render();
}

/** The Needs you items that aren't open, of those shown and the one the app opens at, and Otto hasn't said how they closed. */
function unexplained({ needsYou: open }: PhoneState, shown: readonly Controls[]): string[] {
	if (open === undefined) return [];
	const ids = shown.filter(({ state }) => state === "closed" || state === "unconfirmed").map(({ id }) => id);
	if (opening !== undefined && answers.closed(opening) === undefined) ids.push(opening);
	return [...new Set(ids)].filter((id) => !open.some((item) => item.id === id));
}

/** Makes `nodes` the children of `list`, moving none that is in its place already: a moved node loses the focus. */
function place(list: HTMLElement, nodes: readonly HTMLElement[]): void {
	const kept = new Set<Element>(nodes);
	for (const child of [...list.children]) if (!kept.has(child)) child.remove();
	for (const [i, node] of nodes.entries()) {
		if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null);
	}
}

function render(state: PhoneState = phone.state): void {
	// Not while the owner writes an answer in a line: it stays where they write.
	const follow = atEnd() && !(document.activeElement instanceof HTMLInputElement);
	said.sync(state.entries, imageLines(state), state.answering);
	showName(state.name);
	pictures.sync(state.images, state.reach === "up" ? state.since : undefined);
	const images = new Map(state.images.map((image) => [image.line, image]));
	// Lines are kept by id: a line already drawn is drawn again only if it changed. Its image may come after its text.
	const next = new Map<string, string>();
	const nodes: HTMLLIElement[] = [];
	const drawn: HTMLLIElement[] = [];
	const zone = zoneNow();
	if (zone !== clock.zone) clock = clockIn(zone);
	for (const entry of state.entries) {
		const image = images.get(entry.id);
		const drawnAs = `${image === undefined ? "text" : "image"}:${entry.at === undefined ? "" : `${entry.at} ${zone}`}:${entry.text}`;
		next.set(entry.id, drawnAs);
		const old = rendered.get(entry.id) === drawnAs ? lineOf(entry.id) : null;
		const node = old ?? lineNode(lineView(entry, image), state.name);
		if (old === null) drawn.push(node);
		nodes.push(node);
	}
	// Dividers are apart from `nodes`, which go with `state.entries` one to one.
	const now = new Date();
	const days = clock.days(state.entries, now.getTime());
	const nextDividers = new Map<string, HTMLLIElement>();
	const rows = nodes.flatMap((node, i) => {
		const start = days.get(i);
		const id = state.entries[i]?.id;
		if (start === undefined || id === undefined) return [node];
		const divider = dividerNode(id, start);
		nextDividers.set(id, divider);
		return [divider, node];
	});
	dividers = nextDividers;
	wordDaysAtMidnight(now);
	place(log, rows);
	for (const node of drawn) fitBodies(ottoBodies(node));
	rendered = next;

	answers.saw(state.entries);
	const known = { open: state.needsYou };
	const shown: Controls[] = [];
	for (const [i, entry] of state.entries.entries()) {
		const controls = lineControls(entry, known, answers);
		drawControls(nodes[i] as HTMLLIElement, controls, { up: state.reach === "up", ...acts });
		if (controls !== undefined) shown.push(controls);
	}
	const older = drawLanded(state);
	if (older !== undefined) shown.push(older);
	const inPicker = drawPicker(state);
	if (inPicker !== undefined) shown.push(inPicker);
	drawDismissAll(state);
	settings.draw();
	drawActivity(state);
	announce(shown);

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
	showSendable(state);
	if (pinned !== undefined) toMarked();
	else if (follow) toEnd();
	void askHowClosed(state, unexplained(state, shown));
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
		said.sync(phone.state.entries, imageLines(phone.state), phone.state.answering);
		const outcome = error instanceof SayFailure ? error.outcome : "unconfirmed";
		said.failed(id, error instanceof Error ? error.message : String(error), outcome);
	}
	render();
}

/** The lines of the Conversation that carry an image, each with the request ID it was said under. */
const imageLines = ({ images }: PhoneState) => new Map(images.map(({ line, requestId }) => [line, requestId]));

/** Sends the image `id` of the outbox as `message` has it: the first time, or again. */
async function sendImage(id: number, message: ReturnType<typeof said.sayingAgain>): Promise<void> {
	if (message === undefined) return;
	render();
	const { image, note, requestId } = message;
	try {
		const outcome = await phone.sayImage({ bytes: image.bytes, type: image.type, note, requestId });
		if (outcome.result === "said") said.took(id);
		else {
			const { state, text } = refusalOf(outcome);
			said.failed(id, text, state);
		}
	} catch (error) {
		const outcome = error instanceof SayFailure ? error.outcome : "unconfirmed";
		said.failed(id, error instanceof Error ? error.message : String(error), outcome);
	}
	render();
}

/** The images of the owner's lines. The Conversation stays at its end as they load, or can't. */
const pictures = new Pictures(
	{ read: (line) => phone.readImage(line), onError: (error) => console.error("otto: image", error) },
	(apply) => {
		const follow = atEnd();
		apply();
		if (pinned !== undefined) toMarked();
		else if (follow) toEnd();
	},
);

const settings = new SettingsScreen({
	state: () => phone.state,
	read: () => phone.characterSettings(),
	update: (change) => phone.updateCharacter(change),
	announce: (text) => {
		answered.textContent = text;
	},
});

/** The image attached in the composer. The Conversation stays at its end as the composer grows and shrinks around it. */
const attachment = new Attachment(form, (apply) => {
	const follow = atEnd();
	apply();
	// An image goes without a note too.
	input.required = attachment.image === undefined;
	showSendable(phone.state);
	offer(document.activeElement === input ? suggestedNow() : []);
	if (pinned !== undefined) toMarked();
	else if (follow) toEnd();
});

function showSendable({ reach }: PhoneState): void {
	send.disabled = reach !== "up" || attachment.reading;
}

// The owner's login ended: on their tap (not on its own, which would surprise an app brought back from the background),
// the whole app goes to its start URL. Access sends it through its login (GitHub or a one-time PIN) and back to the
// start URL, in the app's scope, where the page loads afresh and links.
// A deep link not used yet goes through the login with the app, in its URL.
login.addEventListener("click", () => location.assign(opening === undefined ? START_URL : needsYouUrl(opening)));
// What the page said about the Needs you it opened at goes once read: a tap on it, or the owner's next line.
opened.addEventListener("click", dismissOpened);

form.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = input.value.trim();
	// Not without the image on its way into the composer, nor one that can't go now: it stays there.
	if (attachment.reading || (attachment.image !== undefined && phone.state.reach !== "up")) return;
	const image = attachment.take();
	if (image === undefined && text === "") return;
	input.value = "";
	typed();
	if (image !== undefined) {
		dismissOpened();
		// With an image, what is typed is always its note: never a command, nor the answer to a Needs you.
		const requestId = crypto.randomUUID();
		void sendImage(said.sayingImage(image, text, requestId), { image, note: text, requestId });
		return;
	}
	// Alone, it names no Needs you: the picker does.
	if (text === "/answer") {
		openPicker();
		return;
	}
	dismissOpened();
	void say(text);
});
// Enter sends on a keyboard with Shift for a new line; a phone's return key adds a line, and the button sends.
input.addEventListener("keydown", (event) => {
	if (offered.length > 0 && !event.isComposing && !event.shiftKey && suggestionKey(event.key)) {
		event.preventDefault();
		return;
	}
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

/** The commands suggested now, and which of them Enter takes. */
let offered: readonly Suggestion[] = [];
let active = 0;

function offer(next: readonly Suggestion[]): void {
	offered = next;
	active = 0;
	suggestions.replaceChildren(
		...offered.map((suggestion, i) => {
			const option = element("div", "");
			option.id = `suggestion-${i}`;
			option.setAttribute("role", "option");
			option.append(
				element("span", "command", suggestion.command),
				" ",
				element("span", "description", suggestion.description),
			);
			// The composer keeps the focus, and a phone its keyboard.
			option.addEventListener("mousedown", (event) => event.preventDefault());
			option.addEventListener("click", () => take(suggestion));
			return option;
		}),
	);
	suggestions.hidden = offered.length === 0;
	const count = offered.length === 1 ? "1 command" : `${offered.length} commands`;
	const says = offered.length === 0 ? "" : `${count} suggested. Arrow keys choose, Enter takes one.`;
	if (suggested.textContent !== says) suggested.textContent = says;
	activate(0);
}

function activate(at: number): void {
	active = at;
	for (const [i, option] of [...suggestions.children].entries()) {
		option.setAttribute("aria-selected", String(i === active));
	}
	if (offered.length === 0) input.removeAttribute("aria-activedescendant");
	else input.setAttribute("aria-activedescendant", `suggestion-${active}`);
}

/** A key typed while commands are suggested; whether it was for them. */
function suggestionKey(key: string): boolean {
	const chosen = offered[active];
	if (key === "ArrowDown" || key === "ArrowUp") activate(step(active, key === "ArrowDown" ? 1 : -1, offered.length));
	else if (key === "Escape") offer([]);
	else if (key === "Enter" && chosen !== undefined) take(chosen);
	else return false;
	return true;
}

/** `/answer` opens the picker; any other command is said to Otto as if typed. */
function take({ command }: Suggestion): void {
	input.value = command;
	form.requestSubmit();
}

/** The commands to suggest for what is typed: none beside an image, whose note is never one. */
const suggestedNow = () => (attachment.image === undefined ? suggestionsFor(input.value) : []);

/** The composer's text changed. */
function typed(): void {
	fit();
	offer(suggestedNow());
}
input.addEventListener("input", typed);
// The suggestions' keys are the composer's: they go when the focus does, and come back with it.
input.addEventListener("blur", () => offer([]));
input.addEventListener("focus", () => offer(suggestedNow()));

// The app's shell follows the visual viewport: where the browser shrinks only that for the on-screen keyboard (and may
// scroll the page under it, as iOS does), the shell shrinks and moves with it, so the composer stays above the keyboard.
const viewport = window.visualViewport;
/** The visible height, in pixels, up to which the composer is laid out for a short screen (`data-short` in `app.css`). */
const SHORT = 480;
if (viewport) {
	const fitViewport = () => {
		const follow = atEnd();
		const root = document.documentElement.style;
		root.setProperty("--visible-height", `${viewport.height}px`);
		root.setProperty("--visible-top", `${viewport.offsetTop}px`);
		// Not a media query: on iOS those don't see the keyboard.
		document.body.toggleAttribute("data-short", viewport.height <= SHORT);
		document.body.toggleAttribute("data-zoomed", viewport.scale > 1.01);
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

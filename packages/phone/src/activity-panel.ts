// Draws the Factory activity panel's groups (`activity.ts` decides them). All text goes in as text (`textContent`), and
// only a ticket's own issue and pull request become links.
import type { Panel, PanelGroup, Row } from "./activity.ts";

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
	const node = document.createElement(tag);
	node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};

/** What a control is about, for a screen reader that comes to it out of its ticket. */
const about = (ref: string) => element("span", "visually-hidden", ` for ${ref}`);

function rowNode({ key, ref, title, facts, links, decision }: Row, openLine: (id: string) => void): HTMLLIElement {
	const node = element("li", "ticket");
	node.dataset.key = key;
	node.append(element("p", "ref", ref));
	if (title !== "") node.append(element("p", "title", title));
	if (decision !== undefined) {
		node.append(element("p", "waits", decision.what));
		if (decision.why !== "") node.append(element("p", "why", decision.why));
	}
	for (const fact of facts) node.append(element("p", "fact", fact));
	const line = decision?.line;
	if (decision !== undefined && line === undefined) node.append(element("p", "where", "Decided in the factory."));
	const actions = element("div", "actions");
	if (line !== undefined) {
		const open = element("button", "open-line", "Show in the Conversation");
		open.type = "button";
		open.dataset.focus = `${key} line`;
		open.append(about(ref));
		open.addEventListener("click", () => openLine(line));
		actions.append(open);
	}
	for (const { label, url } of links) {
		const link = element("a", "link", label);
		link.href = url;
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		link.dataset.focus = `${key} ${label}`;
		link.append(about(ref));
		actions.append(link);
	}
	if (actions.childElementCount > 0) node.append(actions);
	return node;
}

function groupNode({ id, title, rows, none }: PanelGroup, openLine: (id: string) => void): HTMLElement {
	const node = element("section", "group");
	node.dataset.group = id;
	const heading = element("h3", "", `${title} (${rows.length})`);
	heading.id = `activity-${id}`;
	node.setAttribute("aria-labelledby", heading.id);
	node.append(heading);
	if (rows.length === 0) {
		node.append(element("p", "none", none));
		return node;
	}
	const list = element("ul", "");
	// Safari drops a list's own role when it shows no markers.
	list.setAttribute("role", "list");
	list.append(...rows.map((row) => rowNode(row, openLine)));
	node.append(list);
	return node;
}

/** What each host shows, so that it is drawn again only when that changed: the focus and the scroll then stay. */
const drawn = new WeakMap<HTMLElement, string>();

/** Draws `panel`'s groups in `host`. A control with the focus keeps it; gone, `fallback` takes it. */
export function drawGroups(
	host: HTMLElement,
	{ groups, empty }: Pick<Panel, "groups" | "empty">,
	{ openLine, fallback }: { readonly openLine: (id: string) => void; readonly fallback: HTMLElement },
): void {
	const shape = JSON.stringify([groups, empty]);
	if (drawn.get(host) === shape) return;
	drawn.set(host, shape);
	const focused = host.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;
	const key = focused?.dataset.focus;
	host.replaceChildren(
		...(empty === "" ? [] : [element("p", "empty", empty)]),
		...groups.map((group) => groupNode(group, openLine)),
	);
	if (focused === undefined) return;
	const again = [...host.querySelectorAll<HTMLElement>("[data-focus]")].find((node) => node.dataset.focus === key);
	(again ?? fallback).focus({ preventScroll: true });
}

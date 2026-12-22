// Otto's notifications on the phone, the decisions only: what the app says and offers about them on this browser
// (`notificationState`, `notificationText`), what a push shows (`notificationOf`), and where a tap on one goes
// (`openUrl`, `openFromNotification`). The page (`main.ts`) and the service worker (`sw.ts`) only act on them. Pure, so Node's
// unit tests run them.

/**
 * What the app shows about notifications:
 * - `off`: they can be turned on here, and aren't: the "Turn on notifications" button;
 * - `on`: this browser is subscribed, and Otto keeps a subscription;
 * - `denied`: the owner (or the browser) blocked them: how to allow them in the settings, and no button;
 * - `install`: iOS Safari outside the Home Screen app, which has no push: add Otto to the Home Screen first;
 * - `unsupported`: this browser can't get pushes.
 */
export type NotificationState = "off" | "on" | "denied" | "install" | "unsupported";

export type NotificationFacts = {
	/** Whether the browser has a service worker, `PushManager` and `Notification`. */
	readonly supportsPush: boolean;
	/** Whether the app runs as the installed app (display mode standalone, or iOS's `navigator.standalone`). */
	readonly standalone: boolean;
	/** Whether this is an iPhone or iPad. */
	readonly ios: boolean;
	/** `Notification.permission`. */
	readonly permission: NotificationPermission;
	/** Whether this browser holds a push subscription and Otto says it keeps one. */
	readonly subscribed: boolean;
};

export function notificationState(facts: NotificationFacts): NotificationState {
	if (!facts.supportsPush) return facts.ios && !facts.standalone ? "install" : "unsupported";
	if (facts.permission === "denied") return "denied";
	if (facts.permission === "granted" && facts.subscribed) return "on";
	return "off";
}

/** What the app says for each state; "" where the button says it all. */
export function notificationText(state: NotificationState): string {
	switch (state) {
		case "off":
			return "";
		case "on":
			return "Notifications are on.";
		case "denied":
			return "Notifications are blocked. To get Otto's notifications, allow them for Otto in your settings (on an iPhone or iPad: Settings › Notifications › Otto; in Chrome: the site's settings, Notifications), then open Otto again.";
		case "install":
			return "To get Otto's notifications on an iPhone or iPad, add Otto to your Home Screen (Share › Add to Home Screen) and open it from there.";
		case "unsupported":
			return "This browser can't show Otto's notifications.";
	}
}

/** Whether `userAgent` (and the touch points) is an iPhone or iPad, an iPad on iPadOS 13+ included (it says Macintosh). */
export function isIos(userAgent: string, maxTouchPoints: number): boolean {
	return /\b(iPhone|iPad|iPod)\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1);
}

/** The start page, where a tap on a notification goes when its URL isn't Otto's. */
const START = "/";

/** The URL a notification opens: `url` resolved on Otto's `origin` when it stays there, else Otto's start page. */
export function openUrl(url: unknown, origin: string): string {
	const start = new URL(START, origin).href;
	if (typeof url !== "string" || url === "") return start;
	try {
		const resolved = new URL(url, origin);
		return resolved.origin === origin ? resolved.href : start;
	} catch {
		return start;
	}
}

/** A notification as the service worker shows it: title, body, icon, tag, and the URL its tap opens. */
export type NotificationView = {
	readonly title: string;
	readonly options: {
		readonly body: string;
		readonly icon: string;
		readonly badge: string;
		readonly tag?: string;
		readonly data: { readonly url: string };
	};
};

/** What a push whose payload can't be read shows: every push must show a notification, or Safari drops the subscription. */
const FALLBACK_BODY = "Otto has something for you.";

/**
 * What a push shows, from its decrypted payload (Otto's JSON: title, body, url, tag): its text as plain text (a
 * notification shows no markup), and its URL only when it is on Otto's `origin`. `icon` is the notification's icon and
 * badge: the worker's own `data:` PNG, so showing a notification fetches nothing (see `build.ts`).
 */
export function notificationOf(payload: string | null | undefined, origin: string, icon: string): NotificationView {
	let data: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(payload ?? "");
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
			data = parsed as Record<string, unknown>;
	} catch {}
	const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
	const title = text(data.title) || "Otto";
	const body = text(data.body) || (text(data.title) === "" ? FALLBACK_BODY : "");
	const tag = text(data.tag);
	return {
		title,
		options: {
			body,
			icon,
			badge: icon,
			...(tag === "" ? {} : { tag }),
			data: { url: openUrl(data.url, origin) },
		},
	};
}

/** The service worker's window clients, as far as a tap uses them. */
export type WindowClients = {
	matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]>;
	openWindow(url: string): Promise<unknown>;
};
export type WindowClientLike = {
	readonly url: string;
	focus(): Promise<unknown>;
	navigate(url: string): Promise<unknown>;
};

/**
 * A tap on a notification: brings an open Otto window (on `origin`; the browser's order, most recently focused first) to
 * the front and sends it to `url` unless it is there already; with none, opens a window at `url`. A window that can't be
 * brought to the front is sent to `url` all the same (a browser may refuse the focus alone); one that can't be sent
 * there either (it closed since it was listed, or this worker doesn't control it) is passed over for the next, and with
 * none left a window opens at `url`. A tap never ends with no Otto window.
 */
export async function openFromNotification(clients: WindowClients, url: string, origin: string): Promise<void> {
	const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
	for (const window of windows.filter((each) => sameOrigin(each.url, origin))) {
		const focused = await window.focus().then(
			() => true,
			() => false,
		);
		if (focused && window.url === url) return;
		try {
			await window.navigate(url);
			return;
		} catch {}
	}
	await clients.openWindow(url);
}

function sameOrigin(url: string, origin: string): boolean {
	try {
		return new URL(url).origin === origin;
	} catch {
		return false;
	}
}

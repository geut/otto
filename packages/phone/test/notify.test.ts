import { describe, expect, it } from "vitest";
import {
	isIos,
	type NotificationFacts,
	notificationOf,
	notificationState,
	notificationText,
	openFromNotification,
	openUrl,
} from "../src/notify.ts";

const ORIGIN = "https://otto.example.com";
const ICON = "data:image/png;base64,iVBORw0KGgo=";
const chrome: NotificationFacts = {
	supportsPush: true,
	standalone: false,
	ios: false,
	permission: "default",
	subscribed: false,
};

describe("the notifications' state on this browser", () => {
	it("offers to turn them on where push works and permission isn't decided", () => {
		expect(notificationState(chrome)).toBe("off");
		expect(notificationText("off")).toBe("");
		// Installed on iOS 16.4+: PushManager is there.
		expect(notificationState({ ...chrome, ios: true, standalone: true })).toBe("off");
	});

	it("offers it again when permission is granted but nothing is subscribed (here, or at Otto)", () => {
		expect(notificationState({ ...chrome, permission: "granted" })).toBe("off");
	});

	it("says they are on once permission is granted and subscribed", () => {
		expect(notificationState({ ...chrome, permission: "granted", subscribed: true })).toBe("on");
		expect(notificationText("on")).toBe("Notifications are on.");
	});

	it("says they are blocked, and how to allow them in the settings, when permission is denied", () => {
		expect(notificationState({ ...chrome, permission: "denied" })).toBe("denied");
		expect(notificationState({ ...chrome, permission: "denied", subscribed: true })).toBe("denied");
		expect(notificationText("denied")).toMatch(/^Notifications are blocked\..*settings/);
	});

	it("tells an iPhone in Safari, with no PushManager, to add Otto to the Home Screen", () => {
		const safari = { ...chrome, supportsPush: false, ios: true };
		expect(notificationState(safari)).toBe("install");
		expect(notificationText("install")).toContain("add Otto to your Home Screen");
	});

	it("says push isn't supported where it can't be had otherwise (an old iOS, even installed; another browser)", () => {
		expect(notificationState({ ...chrome, supportsPush: false })).toBe("unsupported");
		expect(notificationState({ ...chrome, supportsPush: false, ios: true, standalone: true })).toBe("unsupported");
		expect(notificationText("unsupported")).toContain("can't show");
	});

	it("tells iPhones and iPads apart from other devices", () => {
		const iphone =
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile Safari";
		const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15";
		const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36";
		expect(isIos(iphone, 5)).toBe(true);
		expect(isIos(ipad, 5)).toBe(true);
		expect(isIos(ipad, 0)).toBe(false); // a Mac
		expect(isIos(android, 5)).toBe(false);
	});
});

describe("the URL a notification opens", () => {
	it("keeps a URL on Otto's origin, resolved", () => {
		expect(openUrl("/?needs-you=1a2b", ORIGIN)).toBe(`${ORIGIN}/?needs-you=1a2b`);
		expect(openUrl(`${ORIGIN}/#x`, ORIGIN)).toBe(`${ORIGIN}/#x`);
	});

	it("opens Otto's start page for a URL from another origin, or none", () => {
		for (const url of [
			"https://evil.example.com/",
			"//evil.example.com/x",
			"http://otto.example.com/",
			"https://otto.example.com:8443/",
			"javascript:alert(1)",
			"data:text/html,x",
			"",
			undefined,
			42,
		]) {
			expect(openUrl(url, ORIGIN), String(url)).toBe(`${ORIGIN}/`);
		}
	});
});

describe("what a push shows", () => {
	it("shows Otto's title, body and icon, with its tag and URL", () => {
		const payload = JSON.stringify({ title: "Otto", body: "Notifications are on", url: "/", tag: "otto-test" });
		expect(notificationOf(payload, ORIGIN, ICON)).toEqual({
			title: "Otto",
			options: {
				body: "Notifications are on",
				icon: ICON,
				badge: ICON,
				tag: "otto-test",
				data: { url: `${ORIGIN}/` },
			},
		});
	});

	it("keeps markup as text, and a URL from another origin opens the start page", () => {
		const payload = JSON.stringify({
			title: "<b>x</b>",
			body: "<img src=x onerror=alert(1)>",
			url: "https://evil.test/",
		});
		const shown = notificationOf(payload, ORIGIN, ICON);
		expect(shown.title).toBe("<b>x</b>");
		expect(shown.options.body).toBe("<img src=x onerror=alert(1)>");
		expect(shown.options.data.url).toBe(`${ORIGIN}/`);
	});

	it("still shows a notification for a payload it can't read", () => {
		for (const payload of [null, "", "not json", "[1]", JSON.stringify({ title: 3 })]) {
			const shown = notificationOf(payload, ORIGIN, ICON);
			expect(shown.title, String(payload)).toBe("Otto");
			expect(shown.options.body, String(payload)).not.toBe("");
			expect(shown.options).not.toHaveProperty("tag");
		}
	});
});

describe("a tap on a notification, with the service worker's clients", () => {
	const at = `${ORIGIN}/?needs-you=1`;
	/** Window clients at these URLs; what the tap did to each, and the windows it opened. */
	/** `fail.closed`: windows that closed since they were listed (neither focus nor navigate works). */
	const clients = (
		urls: string[],
		fail: { focus?: boolean | number[]; navigate?: boolean; closed?: number[] } = {},
	) => {
		const done: string[] = [];
		const windows = urls.map((url, i) => ({
			url,
			focus: async () => {
				if (fail.closed?.includes(i)) throw new TypeError("the window closed");
				if (fail.focus === true || (Array.isArray(fail.focus) && fail.focus.includes(i))) {
					throw new DOMException("not allowed to focus", "InvalidAccessError");
				}
				done.push(`focus ${i}`);
			},
			navigate: async (to: string) => {
				if (fail.closed?.includes(i)) throw new TypeError("the window closed");
				if (fail.navigate) throw new TypeError("not controlled");
				done.push(`navigate ${i} ${to}`);
			},
		}));
		return {
			done,
			clients: {
				matchAll: async () => windows,
				openWindow: async (url: string) => void done.push(`open ${url}`),
			},
		};
	};

	it("brings the open Otto window to the front at the URL", async () => {
		const { done, clients: open } = clients(["https://other.test/", `${ORIGIN}/`]);
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual(["focus 1", `navigate 1 ${at}`]);
	});

	it("only brings it to the front when it is at the URL already", async () => {
		const { done, clients: open } = clients([at]);
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual(["focus 0"]);
	});

	it("opens a window at the URL when no Otto window is open", async () => {
		const { done, clients: open } = clients(["https://other.test/"]);
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual([`open ${at}`]);
	});

	it("opens a window at the URL when the open one can't be sent there", async () => {
		const { done, clients: open } = clients([`${ORIGIN}/`], { navigate: true });
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual(["focus 0", `open ${at}`]);
	});

	it("opens a window when the Otto window already at the URL closed since it was listed", async () => {
		const { done, clients: open } = clients([at], { closed: [0] });
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual([`open ${at}`]);
	});

	it("opens a window when the only Otto window closed since it was listed", async () => {
		const { done, clients: open } = clients([`${ORIGIN}/`], { closed: [0] });
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual([`open ${at}`]);
	});

	it("tries the next Otto window when one closed since it was listed", async () => {
		const { done, clients: open } = clients([at, `${ORIGIN}/`], { closed: [0] });
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual(["focus 1", `navigate 1 ${at}`]);
	});

	it("still sends a window the browser won't bring to the front to the URL", async () => {
		const { done, clients: open } = clients([`${ORIGIN}/`], { focus: true });
		await openFromNotification(open, at, ORIGIN);
		expect(done).toEqual([`navigate 0 ${at}`]);
		const same = clients([at], { focus: true });
		await openFromNotification(same.clients, at, ORIGIN);
		expect(same.done).toEqual([`navigate 0 ${at}`]);
	});
});

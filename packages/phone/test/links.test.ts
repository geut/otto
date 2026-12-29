import { needsYouText } from "@otto/core/conversation";
import { describe, expect, it } from "vitest";
import { drawnParts, linkParts } from "../src/links.ts";
import { bodyParts, lineView } from "../src/view.ts";

const URL_56 = "https://github.com/geut/otto/issues/56";
const URL_57 = "https://github.com/geut/otto/issues/57";
const link = (label: string, url = URL_56) => ({ text: label, url });
const text = (text: string) => ({ text });

describe("the links in a body", () => {
	it("are each complete [label](http(s)://…), apart from the text around them", () => {
		expect(
			linkParts(`Two open:\n- [#56 — Phone approvals](${URL_56})\n- **[#57 — Digest](${URL_57})**, blocked.`),
		).toEqual([
			text("Two open:\n- "),
			link("#56 — Phone approvals"),
			text("\n- **"),
			link("#57 — Digest", URL_57),
			text("**, blocked."),
		]);
		expect(linkParts(`[a](${URL_56})[b](HTTP://example.com/x)`)).toEqual([
			link("a"),
			link("b", "http://example.com/x"),
		]);
	});

	it("are none in a body without any, which stays one text", () => {
		expect(linkParts("")).toEqual([]);
		for (const body of ["nothing here", "- [ ] to do\n- [x] done", `see ${URL_56}`, `<${URL_56}>`, "[a][b] c"]) {
			expect(linkParts(body), body).toEqual([text(body)]);
		}
	});

	it("keep the brackets of a label and the parentheses of a URL", () => {
		expect(linkParts(`[[bug] #56 [phone]](${URL_56})`)).toEqual([link("[bug] #56 [phone]")]);
		expect(linkParts(`[fix \\[bug\\]](${URL_56})`)).toEqual([link("fix [bug]")]);
		expect(linkParts(`[\`a]\` file](${URL_56})`)).toEqual([link("`a]` file")]);
		expect(linkParts("([x](https://example.com/a_(b)_c))")).toEqual([
			text("("),
			link("x", "https://example.com/a_(b)_c"),
			text(")"),
		]);
		expect(linkParts("[x](https://example.com/a_\\(b\\))")).toEqual([link("x", "https://example.com/a_(b)")]);
	});

	it("become links only once their closing parenthesis is there, and stay as they are after", () => {
		const source = `See [#56 — Phone approvals](${URL_56})`;
		for (let end = 1; end < source.length; end++) {
			expect(linkParts(source.slice(0, end))).toEqual([text(source.slice(0, end))]);
		}
		expect(linkParts(source)).toEqual([text("See "), link("#56 — Phone approvals")]);
		expect(linkParts(`${source}, then`)).toEqual([text("See "), link("#56 — Phone approvals"), text(", then")]);
	});

	it.each([
		"javascript:alert(1)",
		"JavaScript:alert(1)",
		"data:text/html,<b>x</b>",
		"mailto:a@example.com",
		"ftp://example.com/x",
		"tel:123",
		"/issues/56",
		"issues/56",
		"#56",
		"//example.com/x",
		"https:example.com",
		"https://",
		"https://exa mple.com",
		"https://example.com/\u0000x",
		"",
	])("aren't made to %j", (target) => {
		expect(linkParts(`a [label](${target}) b`)).toEqual([text(`a [label](${target}) b`)]);
	});

	it.each([
		["a label alone", "[label]"],
		["a missing closing parenthesis", `[label](${URL_56}`],
		["a missing closing parenthesis, with more after", `[label](${URL_56} and more\n)`],
		["a missing bracket", `label](${URL_56})`],
		["an empty label", `[](${URL_56})`],
		["a blank label", `[ ](${URL_56})`],
		["an image", `![alt](${URL_56})`],
		["an image in a label", `[![alt](${URL_57})](${URL_56})`],
		["an escaped opening bracket", `\\[label](${URL_56})`],
		["an escaped closing bracket", `[label\\](${URL_56})`],
		["a space before the parenthesis", `[label] (${URL_56})`],
		["a title", `[label](${URL_56} "a title")`],
		["a link in another's non-HTTP target", `[a](javascript:[b](${URL_56}))`],
		["a label over two paragraphs", `[one\n\ntwo](${URL_56})`],
		["raw HTML", `<a href="${URL_56}">x</a> <script>alert(1)</script> <img src=x onerror=alert(1)>`],
		["one in an HTML attribute", `<img alt="[label](${URL_56})">`],
		["one in an HTML comment", `<!-- [label](${URL_56}) -->`],
		["a <pre> block", `<pre>\n[label](${URL_56})\n\n[label](${URL_56})\n</pre>`],
		["a <script> block not closed yet", `Look:\n<script>\n\n[label](${URL_56})`],
		["a <div> block", `Look:\n<div class="a">\n[label](${URL_56})\n</div>`],
		["a block of another tag alone on its line", `<custom-tag>\n[label](${URL_56})\n</custom-tag>`],
		["an HTML comment not closed yet", `<!--\n\n[label](${URL_56})`],
		["a CDATA block", `<![CDATA[\n[label](${URL_56})\n]]>`],
		["a title with a link in it", `[docs](${URL_56} "See [issue](${URL_57})")`],
		["a title in single quotes with a link in it", `[docs](${URL_56} 'See [issue](${URL_57})' )`],
		["a title in parentheses with a link in it", `[docs](${URL_56} (See [issue](${URL_57})))`],
		["a title on the next line with a link in it", `[docs](${URL_56}\n"See \\" [issue](${URL_57})")`],
		["an image's title with a link in it", `![alt](${URL_56} "See [issue](${URL_57})")`],
		["a fence of tildes with a mixed run in it", `~~~\ncode\n~~~\`\n[label](${URL_56})\n~~~\``],
		["a fence of backticks with a mixed run in it", `\`\`\`\ncode\n\`\`\`~\n[label](${URL_56})\n\`\`\``],
		["inline code", `use \`[label](${URL_56})\` here`],
		["inline code with double backticks", `use \`\` \` [label](${URL_56}) \`\` here`],
		["inline code over a line's end", `use \`a\n[label](${URL_56})\` here`],
		["a fence", `\`\`\`md\n[label](${URL_56})\n\`\`\``],
		["a fence not closed yet", `\`\`\`\n[label](${URL_56})\n`],
		["a fence of tildes", `~~~\n[label](${URL_56})\n~~~`],
		["a fence in a list", `1. \`\`\`\n   [label](${URL_56})\n   \`\`\``],
		["a fence holding a shorter one", `\`\`\`\`\n\`\`\`\n[label](${URL_56})\n\`\`\`\n\`\`\`\``],
	])("aren't taken from %s", (_, body) => {
		expect(linkParts(body)).toEqual([text(body)]);
	});

	it("are found around code, and after a backtick without a pair", () => {
		expect(linkParts(`\`a\` [b](${URL_56}) \`c\``)).toEqual([text("`a` "), link("b"), text(" `c`")]);
		const fence = `\`\`\`\n[no](${URL_57})\n\`\`\`\n`;
		expect(linkParts(`${fence}[b](${URL_56})`)).toEqual([text(fence), link("b")]);
		expect(linkParts(`- the \` key\n- [b](${URL_56})\n- the \` key`)).toEqual([
			text("- the ` key\n- "),
			link("b"),
			text("\n- the ` key"),
		]);
		expect(linkParts(`[a [b](${URL_56}) c](${URL_57})`)).toEqual([text("[a "), link("b"), text(` c](${URL_57})`)]);
	});

	it.each([
		`[docs](${URL_56} "See [issue](${URL_57})" )`,
		`[docs](${URL_56} "See \\" [issue](${URL_57}) \\" it" )`,
		`[docs](${URL_56} 'See [issue](${URL_57})' )`,
		`[docs](${URL_56} (See [issue](${URL_57}) now) )`,
		`> [docs](${URL_56}\n> "See [issue](${URL_57})"\n> )`,
		`![See [issue](${URL_56})](${URL_57})`,
		`![See ![the [issue](${URL_56})](${URL_57}) and [x](${URL_56})](${URL_57} "See [issue](${URL_56})" )`,
		`[a](javascript:[issue](${URL_56}))`,
	])("aren't taken from %s, nor from any start of it as it streams", (source) => {
		for (let end = 1; end <= source.length; end++) {
			expect(linkParts(source.slice(0, end), true)).toEqual([text(source.slice(0, end))]);
		}
		expect(linkParts(source)).toEqual([text(source)]);
	});

	it.each([
		["an image opener", "Image syntax starts with ![. See "],
		["an image's label without a target yet", "![See "],
		["an image's target not closed", `![no](${URL_57} "See `],
		["a title not closed", `[no](${URL_57} "See `],
	])("wait while the answer is written after %s, and are there once it is said", (_, before) => {
		const body = `${before}[#56](${URL_56}) and [#57](${URL_57}).`;
		expect(linkParts(body, true)).toEqual([text(body)]);
		expect(linkParts(body)).toEqual([text(before), link("#56"), text(" and "), link("#57", URL_57), text(".")]);
		// Nothing after the paragraph can make it an image or a title.
		expect(linkParts(`${body}\n\n`, true)).toHaveLength(5);
	});

	it("in an image's label are there once it is said without its target", () => {
		for (const after of ["]", `](${URL_57}`, `](${URL_57} "a title`]) {
			const body = `![See [#56](${URL_56})${after}`;
			expect(linkParts(body, true)).toEqual([text(body)]);
			expect(linkParts(body)).toEqual([text("![See "), link("#56"), text(after)]);
		}
	});

	it("keep out of code that goes on over the lines of one quote, and only of one", () => {
		for (const body of [
			`> Use \`one\n> [no](${URL_56})\` here`,
			`> > Use \`one\n> > [no](${URL_56})\` here`,
			`- > Use \`one\n  > [no](${URL_56})\` here`,
			`> Use \`one\n[no](${URL_56})\` here`,
		]) {
			expect(linkParts(body), body).toEqual([text(body)]);
		}
		for (const [before, after] of [
			["a ` key\n> ", " ` key"],
			["> a ` key\n> > ", " ` key"],
			["> a ` key\n>\n> ", " ` key"],
			["> - a ` key\n> - ", " ` key"],
		] as const) {
			expect(linkParts(`${before}[b](${URL_56})${after}`)).toEqual([text(before), link("b"), text(after)]);
		}
	});

	it.each([
		["a <pre> block", `<pre>\n[no](${URL_57})\n</pre>\n`],
		["a <div> block and a blank line", `<div>\n[no](${URL_57})\n</div>\n\n`],
		["an HTML comment", `<!--\n[no](${URL_57})\n-->\n`],
		["an image", `![See [no](${URL_57})](${URL_57}) `],
		["an image's label without a target", "![no] "],
		["an image not closed in its paragraph", "![no\n\n"],
		["a tag within a line", "a <b>bold</b> word, "],
		["a titled link", `[no](${URL_57} "See [no](${URL_57})") `],
		["a title not closed in its paragraph", `[no](${URL_57} "See\n\n`],
		["a fence closed by a longer run", `~~~\n[no](${URL_57})\n~~~~~\n`],
	])("are found after %s", (_, before) => {
		expect(linkParts(`${before}[b](${URL_56})`)).toEqual([text(before), link("b")]);
	});

	it("take no long time to find, whatever the body", () => {
		const start = performance.now();
		for (const piece of [
			"[",
			"`a``",
			"[a](",
			"<a b=",
			"\\",
			"- ",
			"](https://x(",
			"```\n",
			"<!--",
			"<b>\n",
			"<div>\n\n",
			'[a](b "',
			"[a](b (",
			"[a](b 'c' ",
		]) {
			for (const writing of [false, true]) linkParts(piece.repeat(5_000), writing);
		}
		expect(performance.now() - start).toBeLessThan(2_000);
	});
});

describe("a body with links, as drawn", () => {
	const drawn = (body: string) =>
		drawnParts(linkParts(body)).map(({ text, url, plain }) => (url ? { link: text } : plain ? { plain: text } : text));

	it("has the marks cut off from their pair by a link plain, and the others as they are", () => {
		expect(drawn(`**One**\n- **[a](${URL_56})**: on *your* side\n**Two**`)).toEqual([
			"**One**\n- ",
			{ plain: "**" },
			{ link: "a" },
			{ plain: "**" },
			": on *your* side\n**Two**",
		]);
		expect(drawn(`* **Now:** see [a](${URL_56}) and *then [b](${URL_57}), \`**\`* too`)).toEqual([
			"* **Now:** see ",
			{ link: "a" },
			" and ",
			{ plain: "*" },
			"then ",
			{ link: "b" },
			", `**`",
			{ plain: "*" },
			" too",
		]);
	});

	it("has a dash after a link plain, not a list's", () => {
		expect(drawn(`- [a](${URL_56}) - ready\n- next`)).toEqual(["- ", { link: "a" }, { plain: " -" }, " ready\n- next"]);
	});

	it("is one text without links, whatever its marks", () => {
		expect(drawn("a ** b * c\n- d")).toEqual(["a ** b * c\n- d"]);
	});
});

describe("the parts of a line's body", () => {
	const source = `[#56](${URL_56})`;

	it("have links in Otto's lines, below their heads too", () => {
		expect(bodyParts(lineView({ id: "1", who: "otto", text: source }))).toEqual([link("#56")]);
		const post = lineView({ id: "2", who: "otto", text: `[Ticket geut/otto#8 failed (status failed)]\n${source}` });
		expect(bodyParts(post)).toEqual([link("#56")]);
	});

	it("are only text in the owner's lines and in a Needs you", () => {
		expect(bodyParts(lineView({ id: "1", who: "owner", text: source }))).toEqual([text(source)]);
		const needsYou = needsYouText({ id: "n1", decision: source, options: [source], reasoning: source } as never);
		expect(bodyParts(lineView({ id: "2", who: "otto", text: needsYou }))).toEqual([text(needsYou)]);
	});
});

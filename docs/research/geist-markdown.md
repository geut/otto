# Geist Markdown in the phone conversation

Research for [#52](https://github.com/geut/otto/issues/52), checked locally on 2026-12-28.

**Provisional recommendation: ship the font-only enhancement.** In Chromium and WebKit at phone widths it makes Otto's
answers easier to scan, and it changes neither what is copied nor what a screen reader is given. It stays provisional
until the owner's check on a real iPhone, after merge, tracked on #52: **iOS Safari and the Home Screen app were not
tested.**

This is styling, not Markdown support. The font swaps glyphs in plain text: there are no semantic headings or lists, and
links are not clickable.

## What was tested

The built app, served by `wrangler dev` with a fake model streaming exact text. Local requests skip Access.

| | Chromium | WebKit |
|---|---|---|
| Version | 161.0.8219.4, headless | 27.2, Playwright's Linux build, headless |
| Viewport widths | 360 and 390 CSS px | 360 and 390 CSS px |
| Themes | dark and light | dark and light |

Environment: Ubuntu 26.04.1 on arm64, Node 24.22.3, Playwright 1.66.1, wrangler 4.170.0. The font is the pinned copy
described in [`packages/phone/vendor/geist-markdown`](../../packages/phone/vendor/geist-markdown/README.md).

The evidence is of two kinds:

- **Repeatable:** [`markdown.e2e.test.ts`](../../packages/host-cloudflare/test/markdown.e2e.test.ts), which runs in both
  engines and compares pixels. CI has only Chromium, so its WebKit half runs only where WebKit is installed.
- **Seen once:** screenshots of every case below, in both engines, themes and widths, and a comparison with the app
  built from the base commit (`355e72f`). The partial delimiters were shot at 390 px only. The screenshots are not in
  the repository.

## What was seen

Where the engines or themes differ, the table says so.

| Case | Result |
|---|---|
| Bold, italics, inline code, headings | Styled, while streaming and once said. The `*` and `#` marks stay visible, dimmed. The backticks around code become the ends of a coloured chip. |
| Lists and tasks | `-` is drawn as a bullet, `- [ ]` and `- [x]` as checkboxes, with a done task's text struck and dimmed. Numbered items stay as they are. A wrapped item has no hanging indent. |
| Wrapped bold | Often loses its style on some lines: a middle line of three was plain in both engines at 360 px. Every word stays readable. |
| Wrapped inline code | The weakest case. The chip can stop and start again part-way, leave a small empty chip at a line's end (Chromium), or leave the closing backtick alone on the next line (WebKit). The text stays readable. |
| Wrapped headings | Only the first line is large and bold. The rest looks like body text. |
| Partial delimiters while streaming | An open `**`, `*` or `` ` `` styles the words after it at once, before its pair arrives. Wrapped italics lost their style on the second line. |
| Code fences | The whole message is drawn without styling, headings and bold outside the fence included, with every backtick visible. |
| Other backticks | The same for runs of two or more, and for one without a pair. |
| Links | Raw text, `[a link](https://…)`, wrapped inside the bubble. Not clickable. |
| Emoji | Drawn by the system's emoji font, as before. |
| Non-Latin text | Japanese, Arabic and Cyrillic are readable, but `**` around them stays literal: no bold. |
| Also seen | `~~struck~~` is struck, `>` becomes a bar, `__bold__` and tables stay raw. |

### Light and dark

- **Chromium** uses the font's dark palette in the dark theme and its light palette in the light one.
- **WebKit on Linux ignored `font-palette`** and drew the light palette in both. In the dark theme, inline code is blue
  on a light chip: readable, but it stands out more than intended.
- **Some dimmed text has low contrast.** Measured from the screenshots against the bubble, where WCAG AA asks for 4.5:1:

| | Chromium dark | WebKit dark | Chromium light | WebKit light |
|---|---|---|---|---|
| Text of a done task | 4.0 | 5.0 | 2.6 | 2.7 |
| `~~struck~~` text | 8.4 | 2.6 | 5.1 | 5.1 |

These colours are the font's own. They affect only finished or struck text, so they don't change the recommendation.

### Fitting the lines

The styled glyphs are wider than the ones browsers use to break lines. With CSS alone, WebKit drew long headings up to
55 px past their box at 360 px. The app therefore measures the drawn lines and narrows a body that is too wide, or
draws it without styling if that isn't enough ([`fit.ts`](../../packages/phone/src/fit.ts)). With it, no case above was
clipped or overflowed in either engine. This is the main cost of the font: layout code that depends on how each engine
measures text.

### Copying

Selecting and copying an Otto message gave back its exact source, Markdown marks included, in both engines, for styled
messages and for ones drawn without styling. The e2e test checks both.

### Accessibility

The structure is no worse than the plain-text baseline. Each message is still one paragraph holding one text node with
the source text. Playwright's accessibility snapshot of each message was identical to the base commit's in both engines,
and so was Chromium's full accessibility tree, leaving out its per-line text boxes. No screen reader was run. The
contrast above is a visual cost that the tree doesn't show.

### Font blocked

With the font's request blocked, both engines showed the raw source text in the system font, readable and complete.

## What was not tested

- **iOS Safari and the Home Screen app.** Playwright's WebKit on Linux has other system fonts and text rendering, so it
  doesn't stand in for an iPhone.
- **WebKit in CI**, which installs only Chromium. A WebKit regression shows only in a local run.
- **The deployed app** behind the real Access.
- **VoiceOver** or any other screen reader.
- **Long conversations** on a phone: the cost of measuring lines was not timed.

## The owner's check on #52

On the iPhone, in Safari and in the Home Screen app, in light and dark:

1. Ask Otto for an answer with a long heading, bold, inline code, a list and tasks. Look at it while it streams and
   after: nothing should be cut off at the bubble's right edge.
2. In dark mode, see whether inline code sits on a dark chip (the dark palette) or a light one.
3. Turn the phone, then close and reopen the app: lines should still fit.
4. Copy a message and paste it: the marks should be there.
5. Have VoiceOver read a message, and compare it with one of your own, which doesn't use the font.

If lines are cut off, text is hard to read, or copying or VoiceOver is worse, remove the font and keep the previous
plain display. Semantic Markdown rendering would then be a separate ticket. It is also the way to get clickable links,
styled messages with code blocks, and formatting that survives wrapping.

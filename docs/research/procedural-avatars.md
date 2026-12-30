# Procedural robot avatars for Otto

Research for [#63](https://github.com/geut/otto/issues/63), checked locally on 2026-12-30.

**Recommendation: ship all three body plans, drawn from a random seed that Otto's object makes once, in a plain round
`<img>` of 24 px.** Arch, Walker and Cantilever are told apart by shape alone at that size. Don't add shadcn Avatar: it
needs React, and its useful part is a few lines of CSS.

This is a prototype. The generator is in core ([`avatar.ts`](../../packages/core/src/avatar.ts), `@otto/core/avatar`)
and nothing in the phone app uses it yet.

![Contact sheet: seeds 1 to 20 by body plan, in colour and as shapes alone, large and at 24 px, then crops, a chat line
and a Character settings sketch](avatars/contact-sheet.svg)

The samples are the seeds 1 to 20, all of them: none was picked for its looks. Open the
[sheet](avatars/contact-sheet.svg) at 100% to judge the 24 px rows. `npm run avatars -w @otto/core` draws it again.

## Which shapes read best at 24 px

Judged by eye from Chromium screenshots at device scale 1 and 2, in monochrome with the light strip off.

| Body plan | At 24 px | What tells it apart |
|---|---|---|
| Cantilever | Clearest | One foot, and a slab that reaches out from it. Nothing else has a single support. |
| Arch | Clear | A square gap with upright sides. |
| Walker | Clear, but its variants are the closest to each other | Legs that spread or bend under a narrower body. |

What varies within a plan matters unequally:

| Survives at 24 px | Shows mostly in the preview |
|---|---|
| Which side is heavy or reaches out | Rounded corners and knees |
| The size of an arch's gap, and unequal leg widths | A lintel's overhang of one pixel |
| A block on top | A slab's tilt of 3°, seen as a blurred edge at scale 1 |
| Bent against straight legs | The exact angle of a bend |
| A thick against a thin slab | The light strip: four pixels by one |

Counting the pixels that differ between two samples' shapes at 24 px (of 576, at scale 1), the closest pair is Walkers 12
and 16, with 15. The next closest pair of one plan differs by 25, and the closest pair of different plans by 40. So two
Ottos can look alike, most likely as Walkers: the avatar helps to recognize an Otto, but it doesn't identify one.

Two things tried and dropped:

- **Pins drawn at the hinges.** At the knees they broke the thin legs up at 24 px. At the hips, two dots under a light
  strip looked like a face.
- **Legs that end anywhere.** Feet now stand on one ground line, and an arch's gap is never under 5 px, or it closes up.

## Crop

A round crop cuts wide bodies when they fill the box: the sheet shows a Cantilever losing the end of its slab. The
generator therefore keeps every part inside the circle, which a unit test checks for 5,000 seeds. The wrapper needs no
padding, and the same file works in a square. The cost is size: a robot is at most about 18 px wide in a 24 px avatar. A
rounded square would allow about a quarter more, if the round shape is ever dropped.

The avatar carries its own dark background, the app icon's, so one file works in both themes. In the dark theme that is
also the page's colour, so the circle disappears and the robot stands alone. That reads well.

## The seed

**Recommended: 16 random bytes that Otto's object creates once, keeps in its storage, and serves to its clients.** It is
then the same on every device, and stays through reloads, name changes and new deploys of the same object. It is lost only
with the object's storage, when it is a new Otto anyway.

| Other source | Why not |
|---|---|
| Otto's name, or the owner's email | Personal, and a new name would give another robot. |
| `OTTO_DEPLOY_ID` | Only `npm run setup` sets it, so local development has none, and it is renewed when the Worker's name changes. |
| The Worker's name or address | Chosen by the owner, so it can be personal, and it can change. |
| A random value on each device | The phone and the TUI would show different robots. |

The generator takes only 32 lower-case hex digits and throws on anything else, so a name can't be passed by mistake. It
makes no request and has no title option, as a title could carry a name: the page's `alt` text can say whose avatar it is.

**The same seed gives the same SVG text.** Node 24, Chromium 161 and Playwright's WebKit 27.2 gave identical text for
20,000 seeds. Changing the generator later changes the robots, though: treat it as frozen once an Otto has shown one, or
store a generator version beside the seed.

## shadcn Avatar

Its anatomy is right, and the component isn't for this app.

- It is a React component over Radix, styled with Tailwind. The phone app has none of the three.
- What it does: a root with `rounded-full overflow-hidden`, an image that fills it, and a fallback until the image has
  loaded. Its default is 32 px (`size-8`), and its `sm` size is the 24 px wanted here (`size-6`), as read in its source on
  2026-12-30.
- Here that is a `<span>` with `border-radius: 50%; overflow: hidden` around an `<img>`. An avatar drawn from a seed
  already on the page needs no fallback for a slow network, only for an older object that serves no seed.

The sheet reproduces the anatomy in plain SVG, under shadcn's own slot names, with the fallback and the 32 px size for
comparison. In a chat line 24 px is enough. 32 px takes 8 px more from each line's width at phone size.

## What to ship next

1. **The seed**: Otto's object creates and stores it, and serves it to its clients on a new version of the `Character`
   contract.
2. **The chat line**: the 24 px avatar beside Otto's lines. The phone's CSP has `img-src 'self' blob:`, so a `data:`
   image is refused: use a `blob:` URL, or a path the Worker serves. Measure what the 32 px of width it takes (the avatar
   and its gap) does to long lines at 360 px, and add nothing to the header's height.
3. **Settings → Character**: the 96 px preview above the name, as sketched on the sheet.
4. **Later, if wanted**: a reroll, which is only a new seed, and motion, which must respect reduced-motion preferences.

Before the generator is frozen, consider giving Walkers one more visible difference, such as a third leg or uneven hips:
their variants are the closest.

## What was not tested

- **A real phone.** The sheet was judged on screenshots, not at arm's length on a high-density screen.
- **Other people's eyes.** One reviewer, the author, sorted the shapes, knowing the body plans.
- **Firefox**, and the avatar inside the running phone app.
- **The TUI**, which has no images: it would need another form, or none.

# Saldo icon proposal: Running line

> **Decided on 30 November 2026.** The owner selected Running line and the teal `#0B7D7B`. The masters now live in
> [`branding/`](../../branding/). This page is kept as the record of the exploration.

30 November 2026. A design proposal for the owner to choose Saldo's icon. Nothing outside this directory has changed.

## The decision proposed

One mark and one colour for every place Saldo shows itself: the Windows app (taskbar, tray, Start menu, title bar,
installer), the README header, the dashboard's sidebar and the favicon.

- **Mark: Running line.** An S drawn as one stroke along three ledger rows, turning at the end of each the way a
  running balance is carried down a statement, and finishing on the full bottom row: what is left. It sits in the
  dashboard's existing tile (three corners at radius 15 of 48, one tight corner of 5 at the bottom left, which is the
  sidebar's `border-radius: 12px 12px 12px 4px` at 39 px), so the brand mark people already see becomes the icon.
- **Colour: one teal.** Primary `#0B7D7B` (the dashboard's light-theme accent; white on it 4.96:1), dark-theme partner
  `#2BC4C0` with the glyph in `#05231F` (7.71:1), attention amber `#E8A317` (the app's existing dot), ink `#10192B`,
  paper `#FFFFFF`. It replaces `#1F7A4D` (the desktop icon) and `#154734` (the dashboard's `theme-color`).
- **Attention state:** the amber dot in the top-right corner, cut into the plate with a 1 px gap at 16 px. The desktop
  app has only two tray images (normal and attention); every other state is tooltip and menu text.

The page compares it with two other new concepts, Level (the tile as a container filled to a level) and Bottom line
(the foot of a bank statement), and with the current Three bars mark, which says growth rather than balance and reads
as a spreadsheet or signal meter on the taskbar.

## What is here

| Path | What it is |
| --- | --- |
| `index.html`, `styles.css`, `app.js` | The proposal page: recommendation, concepts, actual sizes and enlarged rasters, Windows and other mock-ups, single colour, construction, and the files that would change. Two controls switch every preview between the four concepts and between light and dark. |
| `icons.js` | The geometry of all four concepts on a 48-unit grid, and the SVG drawing. The page and the masters both come from it. |
| `assets/*.svg` | SVG masters: colour and single colour for each concept; for Running line also the attention pair, the hinted 24 px pair and the dark-theme tile. |
| `build-assets.cjs` | Writes `assets/`, and the chosen mark's masters in `branding/`, from `icons.js`: `node design/icon-proposal/build-assets.cjs`. |
| `tools/check.cjs` | The browser check and review screenshots (see below). |

Everything is local: system fonts (Segoe UI Variable first), no scripts or styles from other sites, no analytics.
Every path was drawn for this proposal; the neighbouring apps in the mock-ups are plain placeholder shapes.

## Serve it

From the repository root:

```sh
python3 -m http.server 8137 --bind 127.0.0.1 --directory design/icon-proposal
```

Then open <http://127.0.0.1:8137/>. View at 100% browser zoom to judge the actual sizes. `?concept=level&theme=dark`
opens the page on a given concept and preview theme.

## Check it

```sh
PLAYWRIGHT=/path/to/node_modules/playwright node design/icon-proposal/tools/check.cjs 8139
```

It serves the directory on the given port, then checks for console and page errors, for any request outside that
server, for horizontal overflow at 360, 390, 768, 1024 and 1440 px, that every concept and both preview themes reach
every preview, that the concept radio group works by keyboard, and that `assets/` matches `icons.js`. It writes
screenshots to `.review/`, which git ignores.

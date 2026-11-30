# Saldo branding

Saldo's mark is the Running line: an S drawn as one stroke along three ledger
rows, finishing on the full bottom row, in the dashboard's tile. The owner
chose it on 30 November 2026 from the
[icon proposal](../design/icon-proposal/README.md).

## Files

| File | What it is |
| --- | --- |
| `icon.svg` | The full-colour master: the teal tile with the white Running line. The README header shows it. |
| `icon-attention.svg` | The same, with the amber attention dot cut into the top-right corner. |
| `icon-24.svg` | The hinted drawing for 24 px, where the master's edges fall mid-pixel. |
| `icon-24-attention.svg` | The hinted 24 px drawing with the attention dot. |
| `mark.svg` | The single-colour mark: the tile with the line cut out, in `currentColor`. |
| `mark-attention.svg` | The single-colour mark with the attention dot. |

`currentColor` takes the colour of the surrounding text when the SVG is placed
inline. In an `<img>` tag there is no surrounding text, and it draws black.

## Colours

| Role | Colour |
| --- | --- |
| Primary: the plate | `#0B7D7B` |
| Dark-theme partner: the plate on dark grounds | `#2BC4C0`, with the glyph in `#05231F` |
| Attention: the dot | `#E8A317` |
| Ink: text and the single-colour mark on light | `#10192B` |
| Paper: the glyph and light grounds | `#FFFFFF` |

## Grid and clear space

Every drawing is on a 48-unit grid, where 3 units are 1 px at 16 px, so edges
on multiples of 3 fall on whole pixels at 16, 32, 48, 64, 128 and 256 px. Keep
12 units of clear space on every side. The smallest use is 16 px.

## Where the geometry comes from

The geometry has one source, `design/icon-proposal/icons.js`, which also draws
the proposal page. `design/icon-proposal/build-assets.cjs` writes these files
and the proposal's own masters from it. Do not edit the SVGs by hand; change
`icons.js` and regenerate them from the repository root:

```sh
node design/icon-proposal/build-assets.cjs
```

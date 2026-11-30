/*
 * Saldo icon concepts: the geometry, and the SVG it draws.
 *
 * One file is the source of every drawing. The page loads it as a plain script (window.SaldoIcons), and
 * build-assets.cjs runs it in a sandbox to write the SVG masters in assets/, so the page and the files cannot drift
 * apart.
 *
 * Every concept is drawn on a 48-unit grid. At 16 px one pixel is 3 units, at 32 px it is 1.5, at 48 px it is 1,
 * so an edge on a multiple of 3 lands on a whole pixel at 16, 32, 48, 64, 128 and 256 px.
 */
(function (root) {
  "use strict";

  // The dashboard tile: three corners on a 15-unit radius and one tight 5-unit corner at the bottom left. At the
  // dashboard's 39 px these are its existing 12 px and 4 px (border-radius: 12px 12px 12px 4px).
  const TILE = "M15 0H33A15 15 0 0 1 48 15V33A15 15 0 0 1 33 48H5A5 5 0 0 1 0 43V15A15 15 0 0 1 15 0Z";

  const concepts = {
    // A. Running line. One 6-unit stroke runs along three ledger rows (centre lines at 12, 24 and 36) and turns
    // between them on radii of 3 (inside) and 9 (outside), centred on (18, 18) and (30, 30): an S, and a balance
    // carried from line to line. The glyph box is 30 x 30, centred. The top row stops at x = 27 so the attention
    // dot keeps 3 units (1 px at 16) of clear plate around it; the bottom row runs the full width of the glyph box
    // (x = 9 to 39), the line that is left.
    running: {
      name: "Running line",
      plate: TILE,
      glyph: "M27 9H18A9 9 0 0 0 18 27H30A3 3 0 0 1 30 33H9V39H30A9 9 0 0 0 30 21H18A3 3 0 0 1 18 15H27Z",
      dot: { cx: 40.5, cy: 7.5, r: 7.5, gap: 3 },
      // At 24 px one unit is half a pixel, so every edge of the master lands mid-pixel. The 24 px frame moves the
      // glyph up and left by one unit (half a pixel) onto whole pixels, and the dot onto (40, 8) with radius 8.
      hint24: { dx: -1, dy: -1, dot: { cx: 40, cy: 8, r: 8, gap: 3 } },
    },
    // B. Level. The tile is a container: a 6-unit wall, a 3-unit gap, and what is left inside it filled to the
    // half-way line (y = 24).
    level: {
      name: "Level",
      plate: TILE,
      glyph: "M15 6H33A9 9 0 0 1 42 15V33A9 9 0 0 1 33 42H7A1 1 0 0 1 6 41V15A9 9 0 0 1 15 6Z M9 24H39V33A6 6 0 0 1 33 39H9Z",
      // In colour the inside is a pale teal, not white, so it does not vanish into a light taskbar.
      lightGlyph: "#D4EEED",
      dot: { cx: 40.5, cy: 7.5, r: 7.5, gap: 3 },
    },
    // C. Bottom line. The end of a bank statement: two entries on 3-unit rules, then the balance on a 6-unit bar
    // with the accountant's second rule under it.
    bottom: {
      name: "Bottom line",
      plate: TILE,
      glyph: "M9 9H24V12H9Z M9 15H30V18H9Z M9 27H39V33H9Z M9 36H39V39H9Z",
      dot: { cx: 40.5, cy: 7.5, r: 7.5, gap: 3 },
    },
    // D. Three bars, the current desktop mark, transcribed from packages/desktop/scripts/mark.mjs on the
    // desktop-app branch: a square inset 0.03 with radius 0.22, bars from 0.2 to 0.8, and the dot at 0.78.
    bars: {
      name: "Three bars",
      plate: "M12 1.44H36A10.56 10.56 0 0 1 46.56 12V36A10.56 10.56 0 0 1 36 46.56H12A10.56 10.56 0 0 1 1.44 36V12A10.56 10.56 0 0 1 12 1.44Z",
      glyph: "M9.6 28.8H17.28V38.4H9.6Z M20.16 21.12H27.84V38.4H20.16Z M30.72 11.52H38.4V38.4H30.72Z",
      dot: { cx: 37.44, cy: 37.44, r: 8.16, gap: 2.4 },
    },
  };

  // The proposed colours. The plate and glyph of each concept use them, except the baseline, which keeps its own.
  const colours = {
    teal: "#0B7D7B", // primary: the dashboard's light-theme accent
    tealDark: "#2BC4C0", // dark-theme partner: the dashboard's dark-theme accent
    onTealDark: "#05231F", // the glyph on the dark-theme partner
    amber: "#E8A317", // attention: the desktop app's existing dot
    ink: "#10192B",
    paper: "#FFFFFF",
    baselineGreen: "#1F7A4D",
  };

  const palettes = {
    light: { plate: colours.teal, glyph: colours.paper },
    dark: { plate: colours.tealDark, glyph: colours.onTealDark },
    baseline: { plate: colours.baselineGreen, glyph: colours.paper },
  };

  let counter = 0;

  /** Moves an absolute path made of M, H, V, A and Z commands by (dx, dy). */
  function translatePath(d, dx, dy) {
    return d.replace(/([MHVAZ])([^MHVAZ]*)/g, (all, cmd, args) => {
      const n = args.trim() ? args.trim().split(/[\s,]+/).map(Number) : [];
      if (cmd === "M") return `M${n[0] + dx} ${n[1] + dy}`;
      if (cmd === "H") return `H${n[0] + dx}`;
      if (cmd === "V") return `V${n[0] + dy}`;
      if (cmd === "A") return `A${n.slice(0, 5).join(" ")} ${n[5] + dx} ${n[6] + dy}`;
      return cmd;
    }).replace(/Z(?=M)/g, "Z ");
  }

  /**
   * One concept as an SVG string.
   * options.mode: "colour" (plate and glyph) or "mono" (the plate with the glyph cut out, in options.fill).
   * options.attention: add the amber dot, cut into the mark with a clear gap.
   * options.palette: { plate, glyph } for colour mode; defaults to the concept's own.
   * options.id: a fixed id prefix (for files); the page gets unique ones.
   * options.title: an accessible name; without it the SVG is hidden from assistive technology.
   * options.hint24: use the concept's hinted 24 px drawing, when it has one.
   */
  function svg(key, options = {}) {
    const base = concepts[key];
    const hint = options.hint24 && base.hint24;
    const c = hint
      ? { ...base, glyph: base.glyph.split(/ (?=M)/).map((part) => translatePath(part, hint.dx, hint.dy)).join(" "), dot: hint.dot }
      : base;
    const mode = options.mode || "colour";
    const palette = options.palette || (key === "bars" ? palettes.baseline : palettes.light);
    const fill = options.fill || "currentColor";
    const amber = options.amber || colours.amber;
    const id = options.id || `sd${++counter}`;
    const a11y = options.title
      ? `role="img" aria-label="${options.title}"`
      : `aria-hidden="true" focusable="false"`;
    const size = options.size ? ` width="${options.size}" height="${options.size}"` : "";
    let body;
    if (mode === "mono") {
      body = `<path fill="${fill}" fill-rule="evenodd" d="${c.plate} ${c.glyph}"/>`;
    } else {
      const glyphFill = c.lightGlyph && palette === palettes.light ? c.lightGlyph : palette.glyph;
      body = `<path fill="${palette.plate}" d="${c.plate}"/><path fill="${glyphFill}" fill-rule="evenodd" d="${c.glyph}"/>`;
    }
    let defs = "";
    if (options.attention) {
      const d = c.dot;
      defs = `<defs><mask id="${id}-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48"><rect width="48" height="48" fill="#fff"/><circle cx="${d.cx}" cy="${d.cy}" r="${d.r + d.gap}" fill="#000"/></mask></defs>`;
      body = `<g mask="url(#${id}-cut)">${body}</g><circle fill="${mode === "mono" ? fill : amber}" cx="${d.cx}" cy="${d.cy}" r="${d.r}"/>`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"${size} ${a11y}>${defs}${body}</svg>`;
  }

  const api = { TILE, concepts, colours, palettes, svg, order: ["running", "level", "bottom", "bars"] };
  root.SaldoIcons = api;
})(typeof window !== "undefined" ? window : globalThis);

"use strict";
// The proposal page: fills every icon slot from icons.js, keeps the previews on the chosen concept and theme,
// rasterises the enlarged tray samples, and draws the construction diagram.
(function () {
  const I = window.SaldoIcons;
  const NAMES = { running: "Running line", level: "Level", bottom: "Bottom line", bars: "Three bars" };
  const root = document.documentElement;
  const params = new URLSearchParams(location.search);
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const state = {
    concept: Object.hasOwn(NAMES, params.get("concept") || "") ? params.get("concept") : "running",
    theme: ["light", "dark"].includes(params.get("theme")) ? params.get("theme") : systemDark ? "dark" : "light",
  };

  const keyFor = (el) => (el.dataset.ic === "sel" ? state.concept : el.dataset.ic);
  function paletteFor(key, el) {
    if (key === "bars") return I.palettes.baseline;
    const pal = el.dataset.pal === "auto" ? state.theme : el.dataset.pal;
    return pal === "dark" ? I.palettes.dark : I.palettes.light;
  }

  function renderIcons() {
    for (const el of document.querySelectorAll(".ic[data-ic]")) {
      const key = keyFor(el);
      const options = {
        mode: el.dataset.mode === "mono" ? "mono" : "colour",
        attention: el.hasAttribute("data-att"),
        palette: paletteFor(key, el),
        hint24: el.hasAttribute("data-hint"),
        title: el.dataset.title,
      };
      const signature = JSON.stringify([key, options.mode, options.attention, options.palette, options.hint24]);
      if (el.dataset.sig === signature) continue;
      el.dataset.sig = signature;
      el.dataset.rendered = key;
      el.innerHTML = I.svg(key, options);
    }
  }

  const loadImage = (text) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("An icon could not be rasterised"));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  });

  // Each enlarged sample: the SVG drawn into a size x size canvas, as Windows would rasterise it, then scaled up with
  // smoothing off onto the taskbar colour, with a faint line between pixels.
  let rasterRun = 0;
  async function renderRasters() {
    const run = ++rasterRun;
    const dpr = window.devicePixelRatio || 1;
    const dark = state.theme === "dark";
    for (const canvas of document.querySelectorAll("canvas[data-raster]")) {
      const key = keyFor(canvas);
      const size = Number(canvas.dataset.size);
      const scale = Number(canvas.dataset.scale || 8);
      const text = I.svg(key, {
        size,
        mode: canvas.dataset.mode === "mono" ? "mono" : "colour",
        attention: canvas.hasAttribute("data-att"),
        hint24: canvas.hasAttribute("data-hint") && size === 24,
        fill: dark ? "#FFFFFF" : "#000000",
        palette: key === "bars" ? I.palettes.baseline : I.palettes.light,
      });
      const img = await loadImage(text);
      if (run !== rasterRun) return;
      const small = document.createElement("canvas");
      small.width = small.height = size;
      small.getContext("2d").drawImage(img, 0, 0, size, size);
      const css = size * scale;
      const device = Math.round(css * dpr);
      canvas.width = canvas.height = device;
      canvas.style.width = `${css}px`;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = dark ? "#202020" : "#F3F3F3";
      ctx.fillRect(0, 0, device, device);
      ctx.drawImage(small, 0, 0, device, device);
      ctx.fillStyle = dark ? "rgba(255,255,255,.07)" : "rgba(0,0,0,.07)";
      const step = device / size;
      const hair = Math.max(1, Math.round(dpr));
      for (let i = 1; i < size; i++) {
        const at = Math.round(i * step);
        ctx.fillRect(at, 0, hair, device);
        ctx.fillRect(0, at, device, hair);
      }
      canvas.dataset.rendered = `${key}:${state.theme}`;
    }
  }

  // The construction diagram of the recommended mark, from the same geometry as the icon.
  function construction() {
    const c = I.concepts.running;
    const teal = I.colours.teal;
    const grid = [];
    for (let i = 0; i <= 48; i += 3) {
      const major = i % 12 === 0;
      const attrs = `stroke="currentColor" stroke-opacity="${major ? 0.22 : 0.09}" stroke-width="${major ? 0.12 : 0.08}"`;
      grid.push(`<line x1="${i}" y1="0" x2="${i}" y2="48" ${attrs}/>`, `<line x1="0" y1="${i}" x2="48" y2="${i}" ${attrs}/>`);
    }
    const g = 'stroke="var(--guide)" stroke-width="0.16" fill="none"';
    const dash = 'stroke-dasharray="0.9 0.6"';
    const label = (x, y, text, anchor = "start", colour = "var(--guide)") => `<text x="${x}" y="${y}" font-size="1.9" fill="${colour}" text-anchor="${anchor}">${text}</text>`;
    const cross = (x, y) => `<path d="M${x - 1} ${y}H${x + 1}M${x} ${y - 1}V${y + 1}" ${g}/>`;
    const d = c.dot;
    const svg = `<svg viewBox="-14 -14 76 76" role="img" aria-label="Construction of the Running line mark on a 48-unit grid, with its rows, turn radii, corner radii, attention dot and clear space">
      <rect x="-12" y="-12" width="72" height="72" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width=".14" stroke-dasharray="1 1"/>
      ${label(-11.2, -9.6, "clear space 12", "start", "currentColor")}
      <path d="${c.plate}" fill="${teal}" fill-opacity=".13" stroke="${teal}" stroke-width=".2"/>
      <g>${grid.join("")}</g>
      <path d="${c.glyph}" fill="${teal}"/>
      <path d="M-2 12H49M-2 24H49M-2 36H49" ${g} ${dash}/>
      ${label(50.6, 12.7, "12")}${label(50.6, 24.7, "24")}${label(50.6, 36.7, "36")}
      <rect x="9" y="9" width="30" height="30" ${g} ${dash}/>
      ${label(24, 44.2, "glyph 30 × 30, centred", "middle")}
      <circle cx="18" cy="18" r="3" ${g}/><circle cx="18" cy="18" r="9" ${g} ${dash}/>
      <circle cx="30" cy="30" r="3" ${g}/><circle cx="30" cy="30" r="9" ${g} ${dash}/>
      ${cross(18, 18)}${cross(30, 30)}
      ${label(-1.6, 19.2, "r 3 / 9", "end")}
      <path d="M33 33L${(33 + 15 * Math.SQRT1_2).toFixed(2)} ${(33 + 15 * Math.SQRT1_2).toFixed(2)}" ${g}/>${cross(33, 33)}
      ${label(46, 51.4, "R 15")}
      <path d="M5 43L${(5 - 5 * Math.SQRT1_2).toFixed(2)} ${(43 + 5 * Math.SQRT1_2).toFixed(2)}" ${g}/>${cross(5, 43)}
      ${label(-1.2, 51.4, "r 5", "middle")}
      <circle cx="${d.cx}" cy="${d.cy}" r="${d.r}" fill="${I.colours.amber}" fill-opacity=".35" stroke="${I.colours.amber}" stroke-width=".2"/>
      <circle cx="${d.cx}" cy="${d.cy}" r="${d.r + d.gap}" ${g} ${dash}/>
      ${label(52.5, 2.2, "dot 7.5", "start")}${label(52.5, 4.6, "gap 3", "start")}
      <path d="M-4 9V15M-5 9H-3M-5 15H-3" ${g}/>${label(-5.4, 12.7, "6", "end")}
      ${label(24, 57.2, "3 units = 1 px at 16 px", "middle", "currentColor")}
    </svg>`;
    document.getElementById("construct-svg").innerHTML = svg;
  }

  function apply(announce) {
    root.dataset.preview = state.theme;
    for (const input of document.querySelectorAll('input[name="concept"]')) input.checked = input.value === state.concept;
    for (const input of document.querySelectorAll('input[name="theme"]')) input.checked = input.value === state.theme;
    for (const card of document.querySelectorAll("[data-card]")) card.classList.toggle("is-on", card.dataset.card === state.concept);
    for (const button of document.querySelectorAll("[data-pick]")) {
      const on = button.dataset.pick === state.concept;
      button.setAttribute("aria-pressed", String(on));
      button.textContent = on ? "Previewing" : "Preview this one";
    }
    for (const span of document.querySelectorAll("[data-name]")) span.textContent = NAMES[state.concept];
    for (const note of document.querySelectorAll("[data-hint-note]")) note.hidden = state.concept !== "running";
    renderIcons();
    renderRasters().catch((error) => console.error(error));
    if (announce) document.getElementById("status").textContent = `Previews show ${NAMES[state.concept]}, ${state.theme}.`;
    const url = new URL(location.href);
    url.searchParams.set("concept", state.concept);
    url.searchParams.set("theme", state.theme);
    history.replaceState(null, "", url);
  }

  document.getElementById("controls").addEventListener("change", (event) => {
    const input = event.target;
    if (input.name === "concept") state.concept = input.value;
    if (input.name === "theme") state.theme = input.value;
    apply(true);
  });
  document.getElementById("controls").addEventListener("submit", (event) => event.preventDefault());
  document.querySelector(".cards").addEventListener("click", (event) => {
    const button = event.target.closest("[data-pick]");
    if (!button) return;
    state.concept = button.dataset.pick;
    apply(true);
  });

  const dpr = window.devicePixelRatio || 1;
  document.getElementById("dpr").textContent = `${Number(dpr.toFixed(2))} device pixel${dpr === 1 ? "" : "s"}`;
  construction();
  apply(false);
  document.documentElement.dataset.ready = "true";
})();

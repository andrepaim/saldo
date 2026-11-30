#!/usr/bin/env node
// Writes the SVG masters in assets/, and the chosen mark's masters in branding/ at the repository root, from the
// geometry in icons.js, the same file the page draws from.
// Run from anywhere: node design/icon-proposal/build-assets.cjs
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const here = __dirname;
const sandbox = {};
vm.runInNewContext(fs.readFileSync(path.join(here, "icons.js"), "utf8"), sandbox);
const I = sandbox.SaldoIcons;
const out = path.join(here, "assets");
fs.mkdirSync(out, { recursive: true });

const files = {
  "saldo-running-line.svg": ["running", { title: "Saldo" }],
  "saldo-running-line-mono.svg": ["running", { mode: "mono", title: "Saldo" }],
  "saldo-running-line-attention.svg": ["running", { attention: true, title: "Saldo, needs attention" }],
  "saldo-running-line-attention-mono.svg": ["running", { mode: "mono", attention: true, title: "Saldo, needs attention" }],
  "saldo-running-line-24.svg": ["running", { hint24: true, title: "Saldo" }],
  "saldo-running-line-24-attention.svg": ["running", { hint24: true, attention: true, title: "Saldo, needs attention" }],
  "saldo-running-line-dark.svg": ["running", { palette: I.palettes.dark, title: "Saldo" }],
  "saldo-level.svg": ["level", { title: "Saldo" }],
  "saldo-level-mono.svg": ["level", { mode: "mono", title: "Saldo" }],
  "saldo-bottom-line.svg": ["bottom", { title: "Saldo" }],
  "saldo-bottom-line-mono.svg": ["bottom", { mode: "mono", title: "Saldo" }],
  "saldo-three-bars.svg": ["bars", { title: "Saldo" }],
  "saldo-three-bars-mono.svg": ["bars", { mode: "mono", title: "Saldo" }],
};

// The chosen mark's masters, at the repository root: Running line, selected on 30 November 2026.
const branding = path.join(here, "..", "..", "branding");
fs.mkdirSync(branding, { recursive: true });

const brandingFiles = {
  "icon.svg": ["running", { title: "Saldo" }],
  "icon-attention.svg": ["running", { attention: true, title: "Saldo, needs attention" }],
  "icon-24.svg": ["running", { hint24: true, title: "Saldo" }],
  "icon-24-attention.svg": ["running", { hint24: true, attention: true, title: "Saldo, needs attention" }],
  "mark.svg": ["running", { mode: "mono", title: "Saldo" }],
  "mark-attention.svg": ["running", { mode: "mono", attention: true, title: "Saldo, needs attention" }],
};

function write(dir, name, key, options, id) {
  const text = I.svg(key, { ...options, id }).replace("<svg ", '<svg width="48" height="48" ');
  fs.writeFileSync(path.join(dir, name), `${text}\n`);
  console.log(path.relative(process.cwd(), path.join(dir, name)));
}

for (const [name, [key, options]] of Object.entries(files)) {
  write(out, name, key, options, name.replace(/\.svg$/, ""));
}
for (const [name, [key, options]] of Object.entries(brandingFiles)) {
  write(branding, name, key, options, `saldo-${name.replace(/\.svg$/, "")}`);
}

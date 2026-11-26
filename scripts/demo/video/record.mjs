// Renders the demo video from a transcript, frame by frame, so every run gives the same file.
//
//   node scripts/demo/video/record.mjs --transcript <file.json> --out <file.webm> [--poster <file.png>]
//                                      [--fps 30] [--stills <dir>]
//
// It needs no system ffmpeg: frames are piped into the encoder Playwright ships (VP9 in WebM).
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

async function encoder() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), ".cache", "ms-playwright");
  const builds = (await fs.readdir(cache)).filter((name) => /^ffmpeg-\d+$/.test(name)).sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
  for (const build of builds) {
    const binary = path.join(cache, build, "ffmpeg-linux");
    try { await fs.access(binary); return binary; } catch { /* try the next build */ }
  }
  throw new Error("No ffmpeg found. Run `npx playwright install ffmpeg` or set FFMPEG_PATH.");
}

const transcriptPath = option("transcript");
const out = option("out");
if (!transcriptPath || (!out && !option("stills"))) {
  console.error("usage: record.mjs --transcript <file.json> --out <file.webm> [--poster <file.png>] [--fps 30] [--stills <dir>]");
  process.exit(2);
}
const fps = Number(option("fps", "30"));
const poster = option("poster");
const stills = option("stills");
const transcript = JSON.parse(await fs.readFile(transcriptPath, "utf8"));

// Uses the browser Playwright expects; when that build is not downloaded, falls back to
// CHROMIUM_PATH or the newest headless shell already in the cache.
async function launch() {
  if (process.env.CHROMIUM_PATH) return chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), ".cache", "ms-playwright");
    const builds = (await fs.readdir(cache)).filter((name) => /^chromium_headless_shell-\d+$/.test(name)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const build of builds) {
      const binary = path.join(cache, build, "chrome-headless-shell-linux64", "chrome-headless-shell");
      try { await fs.access(binary); return await chromium.launch({ headless: true, executablePath: binary }); } catch { /* try the next build */ }
    }
    throw error;
  }
}

const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  await page.goto(pathToFileURL(path.join(here, "player.html")).href);
  const duration = await page.evaluate((data) => window.__load(data), transcript);
  const parts = await page.evaluate(() => window.__parts());
  await page.evaluate(() => document.fonts.ready);

  if (stills) {
    // One still near the end of each part, for review.
    await fs.mkdir(stills, { recursive: true });
    for (const [index, part] of parts.entries()) {
      await page.evaluate((t) => window.__seek(t), part.kind === "title" ? part.start + 2 : part.end - 0.6);
      await page.screenshot({ path: path.join(stills, `${String(index).padStart(2, "0")}-${part.kind}.png`) });
    }
  }
  if (poster) {
    const scene = parts.find((part) => part.kind === "title");
    await page.evaluate((t) => window.__seek(t), scene.start + 2);
    await page.screenshot({ path: poster });
  }

  if (!out) process.exit(0);   // stills only
  await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
  const ffmpeg = spawn(await encoder(), [
    "-loglevel", "error", "-y",
    "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(fps), "-i", "pipe:0",
    "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "30", "-pix_fmt", "yuv420p", "-row-mt", "1", "-g", String(fps * 4),
    out,
  ], { stdio: ["pipe", "inherit", "inherit"] });
  const finished = new Promise((resolve, reject) => {
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`))));
  });

  const frames = Math.ceil(duration * fps);
  for (let index = 0; index < frames; index += 1) {
    await page.evaluate((t) => window.__seek(t), index / fps);
    const jpeg = await page.screenshot({ type: "jpeg", quality: 96 });
    if (!ffmpeg.stdin.write(jpeg)) await new Promise((resolve) => ffmpeg.stdin.once("drain", resolve));
  }
  ffmpeg.stdin.end();
  await finished;
  const { size } = await fs.stat(out);
  console.log(JSON.stringify({ out, seconds: Number(duration.toFixed(2)), frames, fps, bytes: size, parts }, null, 2));
} finally {
  await browser.close();
}

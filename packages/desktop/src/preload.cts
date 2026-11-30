// The window's preload runs with sandbox: true, where Electron loads only CommonJS. The .cts extension makes tsc
// emit dist/src/preload.cjs from the same project as the ES-module main, so the preload needs no bundler.
//
// It exposes nothing. The dashboard learns everything it needs (the version, start at login, sync) from the
// backend's /api/host over HTTP, so no page loaded in the window holds a bridge into main.
export {};

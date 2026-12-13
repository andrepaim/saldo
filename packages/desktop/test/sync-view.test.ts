import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SyncStatus } from "@saldo/core/sync-service";
import { failureNotice, timeAgo, trayMenu, trayModel } from "../src/sync-view.js";

const now = new Date("2026-03-10T12:00:00Z");
const status = (patch: Partial<SyncStatus> = {}): SyncStatus => ({
  configured: true, running: false, lastRun: { at: "2026-03-10T10:00:00Z", ok: true }, lastSuccessAt: "2026-03-10T10:00:00Z", nextRunAt: null,
  schedule: { kind: "interval", hours: 24 }, ...patch,
});
const failedRun = (at = "2026-03-10T11:00:00Z") => ({ at, ok: false, error: "Pluggy refused the keys." });
const ready = (value: SyncStatus | null) => ({ kind: "ready" as const, status: value });

describe("tray model", () => {
  it("says when the last successful sync was", () => {
    assert.deepEqual(trayModel(ready(status()), now), { tooltip: "Saldo: Updated 2 hours ago", statusLine: "Updated 2 hours ago", canSync: true, attention: false });
  });

  it("says Not set up yet and offers no sync before the keys are stored", () => {
    const model = trayModel(ready(status({ configured: false, lastRun: null, lastSuccessAt: null })), now);
    assert.equal(model.statusLine, "Not set up yet");
    assert.equal(model.canSync, false);
  });

  it("says it is not syncing, with the age of the data, when the keys are gone but the ledger has data", () => {
    const model = trayModel(ready(status({ configured: false })), now);
    assert.deepEqual(model, { tooltip: "Saldo: Not syncing, no keys (updated 2 hours ago)", statusLine: "Not syncing, no keys (updated 2 hours ago)", canSync: false, attention: false });
  });

  it("turns Sync now off while a run is going", () => {
    const model = trayModel(ready(status({ running: true })), now);
    assert.equal(model.statusLine, "Syncing…");
    assert.equal(model.canSync, false);
    assert.deepEqual(trayMenu(model).find((item) => "label" in item && item.label === "Sync now"), { label: "Sync now", enabled: false, action: "sync" });
  });

  it("flags a failed sync and still offers to retry", () => {
    assert.deepEqual(trayModel(ready(status({ lastRun: failedRun() })), now), { tooltip: "Saldo: Sync failed", statusLine: "Sync failed", canSync: true, attention: true });
  });

  it("covers the backend starting, stopped, and configured but never synced", () => {
    assert.equal(trayModel({ kind: "starting" }, now).statusLine, "Starting…");
    assert.equal(trayModel(ready(null), now).statusLine, "Starting…");
    assert.deepEqual(trayModel({ kind: "stopped" }, now), { tooltip: "Saldo: Stopped working", statusLine: "Stopped working", canSync: false, attention: true });
    assert.equal(trayModel(ready(status({ lastRun: null, lastSuccessAt: null })), now).statusLine, "Not synced yet");
  });

  it("builds the menu: Open Saldo, Sync now, the disabled status line, Quit", () => {
    assert.deepEqual(trayMenu(trayModel(ready(status()), now)), [
      { label: "Open Saldo", enabled: true, action: "open" },
      { label: "Sync now", enabled: true, action: "sync" },
      { label: "Updated 2 hours ago", enabled: false, action: null },
      { separator: true },
      { label: "Quit", enabled: true, action: "quit" },
    ]);
  });

  it("writes relative times in whole units", () => {
    assert.equal(timeAgo("2026-03-10T11:59:30Z", now), "just now");
    assert.equal(timeAgo("2026-03-10T11:59:00Z", now), "1 minute ago");
    assert.equal(timeAgo("2026-03-10T11:15:00Z", now), "45 minutes ago");
    assert.equal(timeAgo("2026-03-10T11:00:00Z", now), "1 hour ago");
    assert.equal(timeAgo("2026-03-07T12:00:00Z", now), "3 days ago");
    assert.equal(timeAgo("2026-03-11T12:00:00Z", now), "just now", "a clock that moved back is not a negative age");
  });
});

describe("failure notice", () => {
  it("notifies on the move into failure, with the public error text", () => {
    assert.deepEqual(failureNotice(status(), status({ lastRun: failedRun() })), { title: "Saldo could not update your accounts", body: "Pluggy refused the keys. No automatic retry is scheduled. Choose Sync now to retry." });
    assert.ok(failureNotice(null, status({ lastRun: failedRun() })));
  });

  it("stays quiet while a retry runs and when it fails again", () => {
    const failed = status({ lastRun: failedRun() });
    const retrying = status({ running: true, lastRun: failedRun() });
    assert.equal(failureNotice(failed, retrying), null);
    assert.equal(failureNotice(retrying, status({ lastRun: failedRun("2026-03-10T11:30:00Z") })), null);
  });

  it("stays quiet on success and notifies again after a success breaks the run of failures", () => {
    assert.equal(failureNotice(status({ lastRun: failedRun() }), status()), null);
    assert.ok(failureNotice(status(), status({ lastRun: failedRun() })));
  });

  it("says where to fix the keys or Item IDs, and stays quiet when another sync held the ledger", () => {
    const run = (kind: NonNullable<SyncStatus["lastRun"]>["kind"], error: string) => status({ lastRun: { at: "2026-03-10T11:00:00Z", ok: false, error, kind } });
    assert.equal(failureNotice(status(), run("credentials", "Pluggy did not accept the Client ID and Client Secret."))?.body, "Pluggy did not accept the Client ID and Client Secret. Open Saldo and check the keys in Settings.");
    assert.equal(failureNotice(status(), run("item", "Pluggy could not find the Item ID."))?.body, "Pluggy could not find the Item ID. Open Saldo and check the Item IDs in Settings.");
    assert.equal(failureNotice(status(), run("network", "Could not reach Pluggy."))?.body, "Could not reach Pluggy. No automatic retry is scheduled. Choose Sync now to retry.");
    assert.equal(failureNotice(status(), run("busy", "Another sync of this ledger was running.")), null);
  });

  it("offers manual retry when off and a next run only when scheduled", () => {
    const off = status({ schedule: { kind: "off" }, lastRun: failedRun() });
    assert.match(failureNotice(status(), off)!.body, /Automatic sync is off. Choose Sync now to retry/);
    assert.equal(failureNotice(status(), { ...off, configured: false }), null);
    const scheduled = status({ nextRunAt: now.toISOString(), lastRun: failedRun() });
    assert.ok(failureNotice(status(), scheduled)!.body.includes(now.toLocaleString()));
  });

  it("falls back to a plain message when the run has no error text", () => {
    assert.equal(failureNotice(status(), status({ lastRun: { at: "2026-03-10T11:00:00Z", ok: false } }))?.body, "The last sync did not finish. No automatic retry is scheduled. Choose Sync now to retry.");
  });
});

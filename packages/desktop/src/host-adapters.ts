import type { SecretStore } from "@saldo/core/secrets";
import type { SyncSchedule, SyncServiceOptions } from "@saldo/core/sync-service";
import type { HostServices } from "@saldo/web/host";
import type { MainMethods } from "./protocol.js";

// The backend's side of the host services that main provides: each call goes over the RPC channel.

export type CallMain = <M extends keyof MainMethods & string>(method: M, params: MainMethods[M]["params"]) => Promise<MainMethods[M]["result"]>;

/** Secrets live in main's vault; the backend never sees the file or the encryption key. */
export function remoteSecrets(call: CallMain): SecretStore {
  return {
    get: (name) => call("secrets.get", { name }),
    set: async (name, value) => { await call("secrets.set", { name, value }); },
    delete: async (name) => { await call("secrets.delete", { name }); },
  };
}

/** The schedule is kept in the desktop preferences, which only main writes. */
export function remoteSchedule(call: CallMain): SyncServiceOptions["settings"] {
  return {
    read: () => call("schedule.get", null),
    write: async (schedule: SyncSchedule) => { await call("schedule.set", { schedule }); },
  };
}

export function remoteShell(call: CallMain, version: string): NonNullable<HostServices["shell"]> {
  return {
    version,
    startAtLogin: () => call("shell.startAtLogin", null),
    setStartAtLogin: (on) => call("shell.setStartAtLogin", { on }),
  };
}

export const remoteOpenExternal = (call: CallMain) => async (url: string) => { await call("shell.openExternal", { url }); };

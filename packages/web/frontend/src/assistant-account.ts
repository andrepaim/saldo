import { useSyncExternalStore } from "react";
import { api } from "./api";
import type { AssistantAccount } from "./host";

// Two accounts can share a label, so the host's opaque ID decides when there is one.
const accountIdentity = (account: AssistantAccount) => account.connected ? account.connectionId ?? account.label ?? "" : null;

// Every answer about the ChatGPT account passes through here, whichever page asked. Each change of account starts a
// new epoch, and a disconnect is a change, so signing in again under the same name still starts one. A conversation
// lives within one epoch: what was said under one account is never sent under another.
let seen: string | null | undefined;
let epoch = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function observeAccount(account: AssistantAccount): AssistantAccount {
  const identity = accountIdentity(account);
  const changed = seen !== undefined && identity !== seen;
  seen = identity;
  if (changed) { epoch++; listeners.forEach((listener) => listener()); }
  return account;
}

// A caller that has since asked again passes `current`, so an answer it will ignore does not count as what was seen.
export const loadAccount = (current: () => boolean = () => true) => api<AssistantAccount>("/api/assistant").then((account) => current() ? observeAccount(account) : account);
export const postAccount = (path: string, body?: unknown) => api<AssistantAccount>(path, { method: "POST", body: JSON.stringify(body ?? {}) }).then(observeAccount);
export const useAccountEpoch = () => useSyncExternalStore(subscribe, () => epoch);

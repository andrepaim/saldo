import { useSyncExternalStore } from "react";

// Counts the changes this window made to the ledger outside a sync, such as corrections approved in Chat. A page that
// shows ledger figures reads the count and loads again when it moves.
let version = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export const ledgerChanged = () => { version++; listeners.forEach((listener) => listener()); };
export const useLedgerVersion = () => useSyncExternalStore(subscribe, () => version);

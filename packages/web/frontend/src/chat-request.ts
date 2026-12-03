import { useSyncExternalStore } from "react";

// A question another page hands to Chat, such as "help me categorize these". The page that asks calls requestChat and
// then shows Chat; Chat takes the request once it can send, starts a new conversation with it and clears it.
export type ChatRequest = { text: string; nonce: number };

let pending: ChatRequest | null = null;
let issued = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const publish = (next: ChatRequest | null) => { pending = next; listeners.forEach((listener) => listener()); };

export const requestChat = (text: string) => publish({ text, nonce: ++issued });
// Clears the request only if it is still the one the caller saw, so a newer one is never lost.
export const takeChatRequest = (nonce: number) => { if (pending?.nonce === nonce) publish(null); };
export const useChatRequest = () => useSyncExternalStore(subscribe, () => pending);

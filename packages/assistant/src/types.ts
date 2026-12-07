/** The ChatGPT connection as the app shows it: `busy` while a sign-in is in progress, `label` naming the signed-in
 * account, the models the plan offers and the selected one's id, and `message`, a short note for the user.
 * `canDisconnect` is true while Saldo holds anything for an account, including a registration that cannot answer
 * questions (plan use was not allowed, or the sign-in ended): offer Disconnect then, since it is also how to switch to
 * another account. `connectionId` is an opaque random ID while connected, the same for as long as the same ChatGPT account
 * stays signed in here and new for any other: a page tells accounts apart by it, since two can share a label. It is
 * neither the client ID nor the account's subject, and means nothing outside this computer. */
export type AssistantAccount = {
  connected: boolean; busy: boolean; label: string | null; models: Array<{ id: string; label: string }>; model: string | null; message: string | null;
  canDisconnect?: boolean; connectionId?: string | null;
};

/** What one turn streams: answer text as it arrives, the tools the model calls (`declined`: the tool answered without
 * doing its work, as a web lookup Saldo would not run for that transaction; `about: "person"`: a web lookup that searched
 * the name of a person the owner paid, on its result), the ID of each proposal it drafted
 * (a change batch in the ledger, still a draft: the app shows it from the ledger and the person decides), the web pages
 * a company web lookup cited (https only, from the lookup's own citations), and a final `done` or `error`. */
export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; status: "started" | "done" | "failed" | "declined"; about?: "person" }
  | { type: "proposal"; batchId: string }
  | { type: "sources"; sources: Array<{ title: string; url: string }> }
  | { type: "done" }
  | { type: "error"; code: "not_connected" | "quota" | "entitlement" | "unavailable" | "cancelled" | "rejected" | "internal"; message: string };

/** One earlier message of the conversation, resent with every turn. */
export type ChatMessage = { role: "user" | "assistant"; text: string };

/** The chat engine a host offers: the user's own ChatGPT plan answering with Saldo's read tools, and drafting
 * proposals when the host allows it. */
export interface AssistantService {
  account(): Promise<AssistantAccount>;
  connect(): Promise<AssistantAccount>;      // opens the browser; state changes are polled through account()
  cancelConnect(): Promise<AssistantAccount>;
  disconnect(): Promise<AssistantAccount>;
  selectModel(id: string): Promise<AssistantAccount>;
  /** One user turn. History is resent by the caller; nothing is stored upstream. `connectionId` is the account's
   * AssistantAccount.connectionId when the conversation began, and is required with any history (a turn with history
   * and none is refused). The turn runs only under that account, or, for a first question sent without one, under the
   * account signed in when it starts: if another one is signed in, at the start or whenever a token is fetched, it ends
   * with `not_connected` before sending anything more. `turn` is the number the page gave this request, higher than any
   * it gave before; the drafts the turn makes carry it. `openProposals`, given with `turn`, names the undecided
   * proposals the page shows, and before the question is asked every earlier turn's draft not among them is discarded
   * (see `sweepProposals`). */
  turn(input: { history: ChatMessage[]; question: string; signal: AbortSignal; connectionId?: string; turn?: number; openProposals?: string[] }): AsyncIterable<TurnEvent>;
  /** Discards every draft that turns numbered up to `through` made, that is still a draft and that is not among
   * `openProposals`, the undecided proposals the page shows: for when the page stops an answer or clears the
   * conversation with no question to send. `through` is the last turn the page had asked when it made the list, so a
   * sweep that arrives after a later question never touches that question's drafts. An ID the service did not draft is
   * ignored. */
  sweepProposals(openProposals: string[], through: number): Promise<void>;
}

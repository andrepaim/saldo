/**
 * The drafts the chat's drafting tool made in this run that may still be drafts ("open drafts"), and their cleanup.
 * A page can only discard a draft it heard of, and a stream can close before the page hears of one, so the service
 * keeps this list and discards what no window shows any more: a draft leaves the list only once a discard has
 * succeeded or the batch is seen to be no longer a draft. A discard that fails (the ledger busy, say) keeps the draft
 * listed, so the next cleanup tries again. Cleanup only ever marks a draft discarded, in one statement that changes
 * nothing if the person applied it meanwhile; it never applies or edits a batch, and nothing the model sends reaches it.
 *
 * Each draft carries the number of the turn that made it, as the page numbered its request. A page names the proposals
 * it shows together with the last turn it had asked when it made that list (`through`), and a sweep only discards drafts
 * of turns up to that one: a sweep that arrives late cannot discard a draft of a later question, which the list could
 * not yet name. A draft whose turn carried no number is never swept; its own turn and the start-up discard still end it.
 */
import { discardDraft } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";

export interface OpenDrafts {
  /** A draft the drafting tool just made, in the turn the page numbered `turn` (none: never swept). */
  add(id: string, turn?: number): void;
  /** Discards those of `ids` that are open drafts; IDs it did not make are ignored. */
  discard(ids: Iterable<string>): void;
  /** Discards every open draft of turns numbered up to `through` that is not named in `shown`, the undecided proposals
   * a window still shows. An ID in `shown` only keeps a draft; one this list does not hold changes nothing. */
  sweep(shown: Iterable<string>, through: number): void;
  /** The sweep a turn numbered `turn` does as it starts: every earlier turn's draft not in `shown`. A number no higher
   * than one already started comes from a page loaded since (see `docs/desktop.md`), which shows none of the drafts of
   * the page before it, so then every numbered draft not in `shown` is discarded. */
  start(turn: number, shown: Iterable<string>): void;
  /** The open drafts, oldest first. */
  list(): string[];
}

/** `open` gives a fresh writable connection to the existing ledger for one cleanup, which this closes. */
export function createOpenDrafts(open: () => SqliteDatabase): OpenDrafts {
  // Each open draft and the number of the turn that made it.
  const drafts = new Map<string, number | undefined>();
  let started = 0;
  const discard = (ids: Iterable<string>) => {
    const targets = [...new Set(ids)].filter((id) => drafts.has(id));
    if (!targets.length) return;
    let db: SqliteDatabase | undefined;
    try {
      db = open();
      for (const id of targets) {
        try { if (discardDraft(db, id) !== "draft") drafts.delete(id); } catch { /* kept, to be tried again */ }
      }
    } catch { /* the ledger could not be opened: every target is kept */ } finally { if (db?.open) db.close(); }
  };
  const sweep = (shown: Iterable<string>, through: number) => {
    const kept = new Set(shown);
    discard([...drafts].filter(([id, turn]) => turn !== undefined && turn <= through && !kept.has(id)).map(([id]) => id));
  };
  return {
    add: (id, turn) => { drafts.set(id, turn); },
    discard,
    sweep,
    start: (turn, shown) => {
      sweep(shown, turn > started ? turn - 1 : Number.MAX_SAFE_INTEGER);
      started = turn;
    },
    list: () => [...drafts.keys()],
  };
}

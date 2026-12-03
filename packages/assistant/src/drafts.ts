/**
 * The drafts the chat's drafting tool made in this run that may still be drafts ("open drafts"), and their cleanup.
 * A page can only discard a draft it heard of, and a stream can close before the page hears of one, so the service
 * keeps this list and discards what no window shows any more: a draft leaves the list only once a discard has
 * succeeded or the batch is seen to be no longer a draft. A discard that fails (the ledger busy, say) keeps the draft
 * listed, so the next cleanup tries again. Cleanup only ever marks a draft discarded, in one statement that changes
 * nothing if the person applied it meanwhile; it never applies or edits a batch, and nothing the model sends reaches it.
 */
import { discardDraft } from "@saldo/core/changes";
import type { SqliteDatabase } from "@saldo/core/database";

export interface OpenDrafts {
  /** A draft the drafting tool just made. */
  add(id: string): void;
  /** Discards those of `ids` that are open drafts; IDs it did not make are ignored. */
  discard(ids: Iterable<string>): void;
  /** Discards every open draft not named in `shown`, the undecided proposals a window still shows. An ID in `shown`
   * only keeps a draft; one this list does not hold changes nothing. */
  sweep(shown: Iterable<string>): void;
  /** The open drafts, oldest first. */
  list(): string[];
}

/** `open` gives a fresh writable connection to the existing ledger for one cleanup, which this closes. */
export function createOpenDrafts(open: () => SqliteDatabase): OpenDrafts {
  const drafts = new Set<string>();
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
  return {
    add: (id) => { drafts.add(id); },
    discard,
    sweep: (shown) => {
      const kept = new Set(shown);
      discard([...drafts].filter((id) => !kept.has(id)));
    },
    list: () => [...drafts],
  };
}

/* eslint-env browser */
/**
 * Releases finished IDBTransactions like browsers do. Import for its side
 * effect, right after 'fake-indexeddb/auto' and before anything else wraps
 * IDBDatabase.prototype.transaction.
 *
 * fake-indexeddb 6.x keeps every transaction ever created on its internal
 * Database object (`transactions[]` is only filtered for scheduling, never
 * pruned), and a finished transaction still references its event handlers and
 * its rollback log. A benchmark that runs many sessions against one database
 * therefore keeps every session's provider and Y.Doc reachable, and its
 * timings take in the GC work on that heap (figures in ./aging.mjs).
 *
 * This drops them from that list before each new transaction is queued. Only
 * 'finished' ones go: the scheduler, closeConnection and the versionchange
 * checks still need every unfinished transaction listed. It relies on
 * fake-indexeddb internals (pinned to 6.2.5 for it); without them nothing is
 * pruned.
 */
import FDBDatabase from 'fake-indexeddb/lib/FDBDatabase'

const fakeTransaction = FDBDatabase.prototype.transaction
FDBDatabase.prototype.transaction = function (...args) {
  const raw = /** @type {any} */ (this)._rawDatabase
  if (raw && Array.isArray(raw.transactions)) {
    raw.transactions = raw.transactions.filter(tx => tx._state !== 'finished')
  }
  return fakeTransaction.apply(this, args)
}

/**
 * Fail a transaction from outside, as a browser does when the disk is full or
 * the database is closed under it. Unlike `tx.abort()` this also works on a
 * transaction that is already committing, which is where a real commit
 * failure happens; the provider commits its batches as soon as they are
 * queued. Throws, like abort(), when the transaction has already finished.
 *
 * @param {IDBTransaction} tx
 */
export const failTransaction = tx => {
  const fake = /** @type {any} */ (tx)
  // fake-indexeddb only refuses abort() here because of the state it is in.
  if (fake._state === 'committing') fake._state = 'active'
  tx.abort()
}

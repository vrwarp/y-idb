/* eslint-env browser */

/**
 * Memory regression tests for the flush path: what a flush leaves in the
 * updates store is what every later hydration loads back into memory.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {IndexeddbPersistence} provider
 * @return {Promise<Array<Uint8Array>>}
 */
const storedRows = provider => new Promise((resolve, reject) => {
  const db = /** @type {IDBDatabase} */ (provider.db)
  const request = db.transaction(['updates'], 'readonly').objectStore('updates').getAll()
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

/**
 * @param {Array<Uint8Array>} rows
 */
const byteSum = rows => rows.reduce((bytes, row) => bytes + row.byteLength, 0)

/**
 * Run the trim the last flush armed, if any, now instead of after
 * `_storeTimeout`.
 *
 * @param {IndexeddbPersistence} provider
 * @return {Promise<boolean>} Whether one was armed
 */
const runArmedTrim = async provider => {
  if (provider._storeTimeoutId === null) return false
  clearTimeout(/** @type {any} */ (provider._storeTimeoutId))
  provider._storeTimeoutId = null
  provider._trim()
  // Queued behind the trim's transaction.
  await storedRows(provider)
  return true
}

/**
 * @param {string} name
 * @param {object} [opts]
 */
const open = async (name, opts) => {
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc, opts)
  provider._storeTimeout = 1e9 // trims run from runArmedTrim only
  await provider.whenSynced
  return { doc, provider }
}

/**
 * @param {string} name
 */
const reload = async name => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, /** @type {Uint8Array} */ (await readSnapshot(name)))
  return doc
}

/**
 * Overwriting one large value: far fewer than PREFERRED_TRIM_SIZE rows, but
 * the store must stay within the documented bound (base row + budget).
 *
 * @param {t.TestCase} tc
 */
export const testLargeOverwritesAreTrimmedByBytes = async tc => {
  await clearDocument(tc.testName)
  const size = 20_000
  const budget = 100_000
  const { doc, provider } = await open(tc.testName, { trimFullCompactBytes: budget })
  let trims = 0
  for (let i = 0; i < 60; i++) {
    doc.getMap('m').set('k', String(i % 10).repeat(size))
    await provider.flush()
    if (await runArmedTrim(provider)) trims++
    const stored = byteSum(await storedRows(provider))
    t.assert(stored <= size + budget + 1000, `the store stays within its budget (${stored} bytes after ${i + 1} overwrites of ${size})`)
  }
  t.assert(trims >= 5 && trims <= 12, `one trim per budget written, not one per flush (got ${trims})`)
  t.compare((await reload(tc.testName)).getMap('m').toJSON(), { k: '9'.repeat(size) })
  await provider.destroy()
}

/**
 * A document that really is larger than the budget: the threshold follows
 * the base row, so small edits do not trim it over and over. Reopened, the
 * provider does not know the base size; the first trim must learn it without
 * re-encoding the document.
 *
 * @param {t.TestCase} tc
 */
export const testLargeDocumentDoesNotTrimInALoop = async tc => {
  await clearDocument(tc.testName)
  const opts = { trimFullCompactBytes: 1000 }
  let { doc, provider } = await open(tc.testName, opts)
  doc.getMap('m').set('big', 'x'.repeat(50_000))
  await provider.flush()
  t.assert(await runArmedTrim(provider), 'the first trim establishes the base row')
  const edit = async () => {
    let trims = 0
    for (let i = 0; i < 20; i++) {
      doc.getArray('a').push(['y'.repeat(200)])
      await provider.flush()
      if (await runArmedTrim(provider)) trims++
    }
    return trims
  }
  t.assert(await edit() === 0, 'edits far smaller than the base row arm no trim')
  await provider.destroy()
  ;({ doc, provider } = await open(tc.testName, opts))
  const trims = await edit()
  t.assert(trims <= 1, `at most one trim after reopening (got ${trims})`)
  t.assert((await storedRows(provider))[0].byteLength > 50_000, 'the base row is still in place')
  t.assert((await reload(tc.testName)).getArray('a').length === 40)
  await provider.destroy()
}

/**
 * A trim that aborts keeps the byte count, so the next flush arms another.
 *
 * @param {t.TestCase} tc
 */
export const testAbortedByteTrimIsRearmed = async tc => {
  await clearDocument(tc.testName)
  const { doc, provider } = await open(tc.testName, { trimFullCompactBytes: 1000 })
  provider.on('error', () => {})
  const m = doc.getMap('m')
  for (let i = 0; i < 5; i++) {
    m.set('k', String(i).repeat(1000))
    await provider.flush()
  }
  const db = /** @type {IDBDatabase} */ (provider.db)
  const transaction = db.transaction
  db.transaction = /** @type {any} */ (/** @type {any} */ ...args) => {
    const tx = transaction.apply(db, /** @type {any} */ (args))
    tx.abort()
    return tx
  }
  clearTimeout(/** @type {any} */ (provider._storeTimeoutId))
  t.assert(provider._storeTimeoutId !== null, 'precondition: the flushes armed a trim')
  provider._storeTimeoutId = null
  provider._trim()
  db.transaction = transaction
  t.assert((await storedRows(provider)).length === 5, 'precondition: the trim aborted')
  m.set('k', 'last')
  await provider.flush()
  t.assert(await runArmedTrim(provider), 'the next flush arms another trim')
  const rows = await storedRows(provider)
  t.assert(rows.length === 1 && rows[0].byteLength < 1000, 'which consolidates the store')
  t.compare((await reload(tc.testName)).getMap('m').toJSON(), { k: 'last' })
  await provider.destroy()
}

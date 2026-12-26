/* eslint-env browser */

/**
 * Memory regression tests: what stays in the updates store is what every
 * later load reads back into memory, so a trim has to be armed by the bytes
 * written, not only by the number of rows, and by every kind of write.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as promise from 'lib0/promise.js'
import { failTransaction } from './fail-transaction.js'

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
 * Swaps in listener-capturing lifecycle globals for the duration of `fn`, so
 * the test can hide the page the way a browser does (the node harness
 * installs no-op stubs). Providers must be constructed inside `fn`.
 *
 * @param {(fire: (type: 'visibilitychange' | 'pagehide') => void) => Promise<void>} fn
 */
const withPageLifecycle = async fn => {
  const g = /** @type {any} */ (globalThis)
  const originalAdd = g.addEventListener
  const originalRemove = g.removeEventListener
  const originalDocument = g.document
  /** @type {Map<string, Array<Function>>} */
  const listeners = new Map()
  const add = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    listeners.set(type, (listeners.get(type) || []).concat([handler]))
  }
  const remove = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    listeners.set(type, (listeners.get(type) || []).filter(h => h !== handler))
  }
  g.addEventListener = add
  g.removeEventListener = remove
  g.document = { addEventListener: add, removeEventListener: remove, visibilityState: 'hidden' }
  try {
    await fn(type => { (listeners.get(type) || []).forEach(handler => handler()) })
  } finally {
    g.addEventListener = originalAdd
    g.removeEventListener = originalRemove
    g.document = originalDocument
  }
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
 * Sessions that each write less than the budget: what the earlier ones left
 * counts, or it would add up to hundreds of large rows.
 *
 * @param {t.TestCase} tc
 */
export const testLargeOverwritesOfManySessionsAreTrimmed = async tc => {
  await clearDocument(tc.testName)
  const size = 20_000
  const budget = 100_000
  for (let session = 0; session < 20; session++) {
    const { doc, provider } = await open(tc.testName, { trimFullCompactBytes: budget })
    for (let i = 0; i < 2; i++) {
      doc.getMap('m').set('k', String((session + i) % 10).repeat(size))
      await provider.flush()
      await runArmedTrim(provider)
    }
    const stored = byteSum(await storedRows(provider))
    t.assert(stored <= size + budget + 1000, `the store stays within its budget (${stored} bytes after ${session + 1} sessions)`)
    await provider.destroy()
    doc.destroy()
  }
  t.compare((await reload(tc.testName)).getMap('m').toJSON(), { k: '0'.repeat(size) })
}

/**
 * A document that really is larger than the budget: the threshold follows
 * the base row, so small edits do not trim it over and over, neither in the
 * session that wrote it nor in the next one, which learns the size on load.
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
  t.assert(await edit() === 0, 'nor do they after reopening')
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
    failTransaction(tx)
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

/**
 * With a long `writeDebounceMs`, tab switches can write every update before
 * the debounce fires. Those writes never armed a trim, so the store grew by
 * one row per update without bound, and all of it is loaded on every open.
 *
 * @param {t.TestCase} tc
 */
export const testHideWritesArmTheTrim = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 600_000 })
    await persistence.whenSynced
    for (let i = 0; i < PREFERRED_TRIM_SIZE - 1; i++) doc.getArray('t').push([i])
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId === null, 'below the threshold no trim is due')
    doc.getArray('t').push(['last'])
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId !== null, 'a hide write that fills the store must arm the trim')
    for (let i = 0; i < 200 && persistence._dbsize >= PREFERRED_TRIM_SIZE; i++) await promise.wait(50)
    t.assert(persistence._dbsize < PREFERRED_TRIM_SIZE, 'the trim must compact the store')
    await persistence.destroy()
    t.compare((await reload(tc.testName)).getArray('t').length, PREFERRED_TRIM_SIZE)
  })
  await clearDocument(tc.testName)
}

/**
 * The same for few but large updates: page-hide writes count towards the
 * byte budget that arms a trim, like those of a flush.
 *
 * @param {t.TestCase} tc
 */
export const testLargeHideWritesArmTheTrim = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 600_000, trimFullCompactBytes: 10_000 })
    persistence._storeTimeout = 1e9 // only whether a trim is armed matters
    await persistence.whenSynced
    doc.getMap('m').set('k', 'a'.repeat(6_000))
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId === null, 'within the budget no trim is due')
    doc.getMap('m').set('k', 'b'.repeat(6_000))
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId !== null, 'hide writes beyond the byte budget must arm the trim')
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

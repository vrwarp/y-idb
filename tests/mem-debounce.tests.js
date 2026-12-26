/* eslint-env browser */

/**
 * Memory regression tests: a debounced batch is written as merged rows. Each
 * row is a request and a structured clone now, and a row to load later.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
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
 * @param {string} name
 * @param {object} [opts]
 */
const open = async (name, opts) => {
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc, opts)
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
 * The updates of one debounce window are written as merged rows, not as one
 * row, request and structured clone each.
 *
 * @param {t.TestCase} tc
 */
export const testDebouncedBatchIsMerged = async tc => {
  await clearDocument(tc.testName)
  const { doc, provider } = await open(tc.testName, { writeDebounceMs: 60_000 })
  const text = doc.getText('t')
  for (let i = 0; i < 100; i++) text.insert(i, String(i % 10))
  await provider.flush()
  t.assert((await storedRows(provider)).length === 1 && provider._dbsize === 1, 'one row for 100 updates')
  for (let i = 0; i < 250; i++) text.insert(text.length, String(i % 10))
  await provider.flush()
  t.assert((await storedRows(provider)).length === 4 && provider._dbsize === 4, 'a longer batch is merged in bounded runs')
  t.assert((await reload(tc.testName)).getText('t').toString() === text.toString())
  await provider.destroy()
}

/**
 * A failed flush re-buffers the merged batch, and nothing is lost or
 * reordered when the retry writes it with the updates made since.
 *
 * @param {t.TestCase} tc
 */
export const testMergedBatchSurvivesAFailedFlush = async tc => {
  await clearDocument(tc.testName)
  const { doc, provider } = await open(tc.testName, { writeDebounceMs: 60_000 })
  provider.on('error', () => {})
  const m = doc.getMap('m')
  const db = /** @type {IDBDatabase} */ (provider.db)
  const transaction = db.transaction
  let aborted = 0
  db.transaction = /** @type {any} */ (/** @type {any} */ ...args) => {
    const tx = transaction.apply(db, /** @type {any} */ (args))
    if (aborted++ === 0) {
      db.transaction = transaction
      queueMicrotask(() => failTransaction(tx))
    }
    return tx
  }
  for (let i = 0; i < 20; i++) m.set('k' + i, i)
  const failed = new Promise(resolve => provider.once('error', resolve))
  const flushed = provider.flush()
  await failed
  m.set('k0', 'later')
  m.delete('k1')
  await flushed
  t.assert(aborted === 1, 'precondition: the first flush aborted')
  t.compare((await reload(tc.testName)).getMap('m').toJSON(), m.toJSON())
  await provider.destroy()
}

/**
 * An update detached while it was buffered makes the batch unmergeable. It
 * must be reported and its content written, not dropped by the merge.
 *
 * @param {t.TestCase} tc
 */
export const testDetachedUpdateIsNotMergedAway = async tc => {
  await clearDocument(tc.testName)
  const { doc, provider } = await open(tc.testName, { writeDebounceMs: 60_000 })
  let errors = 0
  provider.on('error', () => { errors++ })
  const arr = doc.getArray('a')
  arr.push([1])
  doc.once('update', (/** @type {Uint8Array} */ update) => {
    structuredClone(update, { transfer: [update.buffer] })
  })
  arr.push([2])
  arr.push([3])
  await provider.flush()
  t.assert(errors === 1, 'the detached update is reported')
  t.compare((await reload(tc.testName)).getArray('a').toArray(), [1, 2, 3])
  await provider.destroy()
}

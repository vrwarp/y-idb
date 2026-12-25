/* eslint-env browser */

import * as Y from 'yjs'
import * as t from 'lib0/testing'
import { IndexeddbPersistence, storeState, clearDocument, readSnapshot, PREFERRED_TRIM_SIZE } from '../src/y-idb.js'

/**
 * @param {string} name
 * @return {Promise<number>} Number of rows in the updates store
 */
const countRows = async name => {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  const count = await new Promise((resolve, reject) => {
    const request = db.transaction(['updates'], 'readonly').objectStore('updates').count()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
  return count
}

/**
 * Destroy the provider as soon as a trim has added its merged row, i.e.
 * before the trim deletes the rows that one replaces.
 *
 * @param {string} name
 * @param {boolean} forceStore
 * @param {number} expectedRows
 */
const testInterruptedTrim = async (name, forceStore, expectedRows) => {
  await clearDocument(name)
  const doc = new Y.Doc()
  const text = doc.getText('t')
  const persistence = new IndexeddbPersistence(name, doc)
  await persistence.whenSynced
  // Establish the base row and the trim record.
  text.insert(0, 'base')
  await persistence.flush()
  await storeState(persistence, true)
  for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) text.insert(0, 'ab')
  await persistence.flush()

  const add = IDBObjectStore.prototype.add
  let interrupted = false
  IDBObjectStore.prototype.add = function (/** @type {[any, any?]} */ ...args) {
    IDBObjectStore.prototype.add = add
    const request = add.apply(this, args)
    // Registered before the trim's own handler, so it runs first.
    request.addEventListener('success', () => {
      interrupted = true
      persistence.destroy()
    })
    return request
  }
  try {
    await storeState(persistence, forceStore)
  } finally {
    IDBObjectStore.prototype.add = add
  }
  await persistence.destroy()
  t.assert(interrupted, 'destroy() ran between the add and the delete of the trim')

  const rows = await countRows(name)
  t.assert(rows === expectedRows, `the replaced rows are deleted (${rows} rows left, expected ${expectedRows})`)

  const reloaded = new Y.Doc()
  Y.applyUpdate(reloaded, /** @type {Uint8Array} */ (await readSnapshot(name)))
  t.compareStrings(reloaded.getText('t').toString(), text.toString())
}

/**
 * @param {t.TestCase} _tc
 */
export const testDestroyDuringFullConsolidationDeletesReplacedRows = async _tc => {
  await testInterruptedTrim('mem-20-full', true, 1)
}

/**
 * @param {t.TestCase} _tc
 */
export const testDestroyDuringIncrementalTrimDeletesReplacedRows = async _tc => {
  // The base row and one delta row.
  await testInterruptedTrim('mem-20-incremental', false, 2)
}

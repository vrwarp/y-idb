/* eslint-env browser */

/**
 * `_requeueInitialState` buffers the whole doc state, which already contains
 * every buffered update: those must not be held and written a second time.
 */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'

/**
 * @param {string} name
 * @return {Promise<Array<Uint8Array>>} the raw rows of the 'updates' store
 */
const storedRows = name => new Promise((resolve, reject) => {
  const open = indexedDB.open(name)
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    const req = db.transaction(['updates'], 'readonly').objectStore('updates').getAll()
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      db.close()
      resolve(req.result)
    }
  }
})

/**
 * @param {Array<Uint8Array>} updates
 * @return {Array<any>}
 */
const decode = updates => {
  const doc = new Y.Doc()
  updates.forEach(update => Y.applyUpdate(doc, update))
  return doc.getArray('t').toArray()
}

/**
 * @param {t.TestCase} tc
 */
export const testRequeueInitialStateReplacesBufferedUpdates = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  doc.getArray('t').push(['initial'])
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  // Same tick as construction: the database is not open, both edits buffer.
  doc.getArray('t').push(['a'])
  doc.getArray('t').push(['b'])

  persistence._requeueInitialState()
  const buffered = persistence._pendingUpdates.slice()
  await persistence.destroy()

  t.compare(decode(buffered), ['initial', 'a', 'b'], 'the buffer must cover all content')
  t.assert(buffered.length === 1, `the state must replace the buffer, got ${buffered.length} entries`)
  t.compare(decode(await storedRows(tc.testName)), ['initial', 'a', 'b'])
}

/**
 * Same through the public surface: hydration fails while an edit is buffered,
 * and the following flush must write one row, not the state plus the edit.
 *
 * @param {t.TestCase} tc
 */
export const testFailedHydrationWritesBufferedEditOnce = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  doc.getArray('t').push(['initial'])
  let calls = 0
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async work => {
    if (calls++ === 0) throw new Error('runner rejects the hydration transaction')
    return work()
  }
  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner, writeDebounceMs: 60000 })
  const failed = new Promise(resolve => persistence.on('error', resolve))
  doc.getArray('t').push(['edit'])
  await failed
  await persistence.flush()
  const rows = await storedRows(tc.testName)
  await persistence.destroy()

  t.compare(decode(rows), ['initial', 'edit'], 'no content may be lost')
  t.assert(rows.length === 1, `the edit must not be written twice, got ${rows.length} rows`)
}

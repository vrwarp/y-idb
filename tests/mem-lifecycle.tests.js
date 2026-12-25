/* eslint-env browser */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'

/**
 * Regression tests for doc-sized work and buffers at teardown (destroy(),
 * clearData()). They count encodes of the doc and the rows written instead
 * of measuring the heap.
 */

/**
 * Count the walks over all clients of `doc`. Y.encodeStateAsUpdate, an ES
 * module export, cannot be wrapped, but each full encode takes the same
 * number of these walks (state vector, delete set), so compare the count
 * with that of a reference encode.
 *
 * @param {Y.Doc} doc
 * @return {{ count: number }}
 */
const countClientWalks = doc => {
  const counter = { count: 0 }
  const clients = doc.store.clients
  const forEach = clients.forEach
  clients.forEach = /** @type {any} */ (function (/** @type {any} */ f, /** @type {any} */ thisArg) {
    counter.count++
    return forEach.call(clients, f, thisArg)
  })
  return counter
}

/**
 * @param {string} name
 * @return {Promise<Y.Doc>} A fresh doc with everything stored in `name`
 */
const load = async name => {
  const doc = new Y.Doc()
  const snapshot = await readSnapshot(name)
  if (snapshot !== null) Y.applyUpdate(doc, snapshot)
  return doc
}

/**
 * Tearing down an unsynced provider of a doc with content must encode the
 * doc once, for the row it writes.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyBeforeSyncEncodesDocOnce = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  doc.getText('t').insert(0, 'existing')
  // What one encode costs with the installed yjs.
  const walks = countClientWalks(doc)
  Y.encodeStateAsUpdate(doc)
  const perEncode = walks.count
  t.assert(perEncode > 0)
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  walks.count = 0
  await persistence.destroy()
  t.compare(walks.count, perEncode, 'the doc must be encoded exactly once')
  t.assert(!persistence._initialStatePending)
  t.compare((await load(tc.testName)).getText('t').toString(), 'existing')
}

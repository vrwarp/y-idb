/* eslint-env browser */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'

/**
 * Count how often `doc.store.pendingStructs` is read. Every whole-state encode
 * (`Y.encodeStateAsUpdate(doc)`) reads it a fixed number of times, so the
 * count measures encodes without mocking the yjs module.
 *
 * @param {Y.Doc} doc
 * @return {{ reads: number }}
 */
const countPendingReads = doc => {
  const counter = { reads: 0 }
  let value = doc.store.pendingStructs
  Object.defineProperty(doc.store, 'pendingStructs', {
    configurable: true,
    enumerable: true,
    get: () => {
      counter.reads++
      return value
    },
    set: v => { value = v }
  })
  return counter
}

/**
 * destroy() before the initial sync, on a doc with pre-existing content, needs
 * the whole doc state once. Encoding it twice holds two O(doc) buffers.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyEncodesUnsyncedStateOnce = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  doc.getArray('a').insert(0, ['existing'])
  const counter = countPendingReads(doc)
  Y.encodeStateAsUpdate(doc)
  const readsPerEncode = counter.reads
  t.assert(readsPerEncode > 0, 'the probe must observe an encode')

  const persistence = new IndexeddbPersistence(tc.testName, doc)
  doc.getArray('a').push(['edit'])
  t.assert(!persistence.synced)
  counter.reads = 0
  await persistence.destroy()
  t.compare(counter.reads, readsPerEncode, 'destroy() must encode the whole doc exactly once')

  const snapshot = await readSnapshot(tc.testName)
  t.assert(snapshot !== null)
  const reloaded = new Y.Doc()
  Y.applyUpdate(reloaded, /** @type {Uint8Array} */ (snapshot))
  t.compare(reloaded.getArray('a').toArray(), ['existing', 'edit'])
}

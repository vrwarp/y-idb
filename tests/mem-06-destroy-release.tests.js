/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * A destroyed provider that the app still references must not keep the closed
 * connection or buffered update bytes alive.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyReleasesConnectionAndBuffers = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60_000 })
  await persistence.whenSynced
  doc.getArray('t').insert(0, ['buffered-at-destroy'])
  await persistence.destroy()

  t.assert(persistence.db === null, 'destroyed provider still references its closed db')
  t.compare(persistence._pendingUpdates.length, 0)
  t.assert(persistence._takeQueuedFlush === null)
  // what stays usable
  t.assert(persistence.doc === doc)
  t.compare(persistence.name, tc.testName)
  t.assert(persistence.synced)
  t.assert((await persistence._db) !== null)
  // late callbacks and repeated teardown tolerate the released state
  await persistence._unloadListener()
  await persistence.flush()
  await persistence.destroy()

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compare(doc2.getArray('t').toArray(), ['buffered-at-destroy'])
  await persistence2.destroy()
}

/**
 * With a database that never opened there is nothing to write to, so the
 * buffered bytes must be dropped by destroy() rather than retained.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyReleasesBuffersAfterOpenFailure = async tc => {
  await clearDocument(tc.testName)
  // a database at a higher version than the provider asks for: open() fails
  await new Promise((resolve, reject) => {
    const request = indexedDB.open(tc.testName, 1000)
    request.onsuccess = () => {
      request.result.close()
      resolve(undefined)
    }
    request.onerror = () => reject(request.error)
  })
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  persistence.on('error', () => {})
  doc.getArray('t').insert(0, ['never-persistable'])
  await persistence.destroy().catch(() => {})

  t.compare(persistence._pendingUpdates.length, 0, 'destroyed provider still holds update bytes')
  t.compare(doc.getArray('t').toArray(), ['never-persistable'])
  await clearDocument(tc.testName)
}

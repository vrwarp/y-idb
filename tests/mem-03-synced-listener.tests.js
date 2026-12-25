/* eslint-env browser */

/**
 * `whenSynced` needs the 'synced' event exactly once. Its listener (and the
 * closure it holds) must not stay registered for the rest of the provider's
 * life.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {IndexeddbPersistence} persistence
 * @return {number}
 */
const syncedListenerCount = persistence => {
  const observers = /** @type {any} */ (persistence)._observers.get('synced')
  return observers === undefined ? 0 : observers.size
}

/**
 * @param {t.TestCase} tc
 */
export const testWhenSyncedListenerIsRemovedAfterSynced = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  t.assert(await persistence.whenSynced === persistence, 'whenSynced resolves with the provider')
  t.compare(syncedListenerCount(persistence), 0, 'no synced listener is left after whenSynced resolved')
  doc.getArray('a').insert(0, ['x', 'y'])
  await persistence.destroy()

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compare(syncedListenerCount(persistence2), 0, 'no synced listener is left on a provider that loaded stored data')
  t.compare(doc2.getArray('a').toArray(), ['x', 'y'], 'stored content is loaded')
  await persistence2.destroy()
}

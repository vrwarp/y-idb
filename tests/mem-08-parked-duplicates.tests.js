/* eslint-env browser */

import * as Y from 'yjs'
import * as idb from 'lib0/indexeddb.js'
import { IndexeddbPersistence, clearDocument, fetchUpdates, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

const LOADS = 5

/**
 * Tab A parks `parked` (its dependency `dependency` never reaches the
 * database) and then loads unrelated rows from another tab several times.
 *
 * @param {string} name
 * @param {Uint8Array} parked
 * @return {Promise<Array<Uint8Array>>} all persisted rows afterwards
 */
const loadRepeatedly = async (name, parked) => {
  await clearDocument(name)
  const docA = new Y.Doc()
  const pA = new IndexeddbPersistence(name, docA)
  await pA.whenSynced
  const docB = new Y.Doc()
  const pB = new IndexeddbPersistence(name, docB)
  await pB.whenSynced

  Y.applyUpdate(docA, parked, 'remote')
  t.assert(docA.store.pendingStructs !== null || docA.store.pendingDs !== null, 'the remote update is parked')

  for (let i = 0; i < LOADS; i++) {
    docB.getArray('pad').push([i])
    await pB.flush()
    await fetchUpdates(pA)
    await pA.flush()
  }
  t.assert(docA.getArray('pad').length === LOADS, 'every load saw the other tab\'s row')

  const [store] = idb.transact(/** @type {IDBDatabase} */ (pA.db), ['updates'], 'readonly')
  const rows = await idb.getAll(store)
  await pA.destroy()
  await pB.destroy()
  docA.destroy()
  docB.destroy()
  return rows
}

/**
 * The parked update is persisted (it survives a reload and integrates once
 * its dependency shows up).
 *
 * @param {string} name
 * @param {Uint8Array} dependency
 * @param {Array<string>} expected
 */
const assertPersisted = async (name, dependency, expected) => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, /** @type {Uint8Array} */ (await readSnapshot(name)))
  Y.applyUpdate(doc, dependency)
  t.compare(doc.getArray('t').toJSON(), expected, 'the parked update was persisted')
  t.assert(doc.getArray('pad').length === LOADS)
  doc.destroy()
  await clearDocument(name)
}

/**
 * @param {t.TestCase} tc
 */
export const testParkedStructsAreQueuedOnlyOnce = async tc => {
  const remote = new Y.Doc()
  const arr = remote.getArray('t')
  arr.insert(0, ['x'])
  const u1 = Y.encodeStateAsUpdate(remote)
  const sv1 = Y.encodeStateVector(remote)
  arr.insert(1, ['y'])
  const u2 = Y.encodeStateAsUpdate(remote, sv1)

  const rows = await loadRepeatedly(tc.testName, u2)
  const copies = rows.filter(row => Y.decodeUpdate(row).structs.some(s => s.id.client === remote.clientID))
  t.compare(copies.length, 1, 'rows holding the parked structs')
  await assertPersisted(tc.testName, u1, ['x', 'y'])
  remote.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testParkedDeleteSetIsQueuedOnlyOnce = async tc => {
  const remote = new Y.Doc()
  const arr = remote.getArray('t')
  arr.insert(0, ['x', 'z'])
  const u1 = Y.encodeStateAsUpdate(remote)
  const sv1 = Y.encodeStateVector(remote)
  arr.delete(1, 1)
  const del = Y.encodeStateAsUpdate(remote, sv1)

  const rows = await loadRepeatedly(tc.testName, del)
  const copies = rows.filter(row => Y.decodeUpdate(row).ds.clients.has(remote.clientID))
  t.compare(copies.length, 1, 'rows holding the parked delete set')
  await assertPersisted(tc.testName, u1, ['x'])
  remote.destroy()
}

/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, writeSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as idb from 'lib0/indexeddb.js'

/**
 * Loading must drop each raw row once it has been applied. Otherwise the whole
 * raw database stays alive next to the decoded document until the load ends.
 *
 * @param {t.TestCase} tc
 */
export const testLoadReleasesAppliedRows = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const source = new Y.Doc()
  /** @type {Array<Uint8Array>} */
  const updates = []
  source.on('update', /** @param {Uint8Array} u */ u => updates.push(u))
  for (let i = 0; i < 3; i++) source.getArray('a').push([i])
  await writeSnapshot(name, updates[0])
  const raw = await idb.openDB(name, () => {})
  const [store] = idb.transact(raw, ['updates'])
  await idb.addAutoKey(store, updates[1])
  await idb.addAutoKey(store, updates[2])
  raw.close()

  /** @type {Array<{ request: IDBRequest, loaded: number }>} */
  const reads = []
  const realGetAll = IDBObjectStore.prototype.getAll
  /**
   * @this {IDBObjectStore}
   * @param {any} [query]
   * @param {number} [count]
   */
  const patchedGetAll = function (query, count) {
    const request = realGetAll.call(this, query, count)
    if (this.name === 'updates') {
      const read = { request, loaded: 0 }
      reads.push(read)
      // registered before the provider's handler, so the rows are untouched
      request.addEventListener('success', () => { read.loaded = request.result.length })
    }
    return request
  }
  IDBObjectStore.prototype.getAll = patchedGetAll
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc)
  try {
    await provider.whenSynced
  } finally {
    IDBObjectStore.prototype.getAll = realGetAll
  }

  t.compare(doc.getArray('a').toArray(), [0, 1, 2], 'all rows were applied')
  const loads = reads.filter(read => read.loaded > 0)
  t.assert(loads.length === 1 && loads[0].loaded === 3, 'captured the load of the three rows')
  const retained = /** @type {Array<any>} */ (loads[0].request.result).filter(row => row instanceof Uint8Array)
  t.assert(retained.length === 0, `rows array still holds ${retained.length} raw updates after the load`)

  await provider.destroy()
  const reloaded = new Y.Doc()
  const provider2 = new IndexeddbPersistence(name, reloaded)
  await provider2.whenSynced
  t.compare(reloaded.getArray('a').toArray(), [0, 1, 2], 'database content is intact')
  await provider2.destroy()
}

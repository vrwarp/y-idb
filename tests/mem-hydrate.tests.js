/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * Persist `n` updates of one new doc under `name`, one row each.
 *
 * @param {string} name
 * @param {number} n
 */
const seedRows = async (name, n) => {
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc)
  await provider.whenSynced
  for (let i = 0; i < n; i++) {
    doc.getArray('t').push([i])
    await provider.flush()
  }
  await provider.destroy()
  doc.destroy()
}

/**
 * Run `f` while recording every updates-store getAll() request.
 *
 * @param {(requests: Array<IDBRequest<Array<any>>>) => Promise<void>} f
 */
const recordGetAll = async f => {
  /** @type {Array<IDBRequest<Array<any>>>} */
  const requests = []
  const proto = IDBObjectStore.prototype
  const getAll = proto.getAll
  /**
   * @this {IDBObjectStore}
   * @param {any} args
   */
  proto.getAll = function (...args) {
    const request = getAll.apply(this, args)
    if (this.name === 'updates') requests.push(request)
    return request
  }
  try {
    await f(requests)
  } finally {
    proto.getAll = getAll
  }
}

/**
 * The array getAll() resolves to stays referenced (by the request and the
 * promise chain) until the load is over. Its rows must be let go of as they
 * are applied, or all of them are in memory next to the finished doc.
 *
 * @param {t.TestCase} tc
 */
export const testRowsAreReleasedAsTheyAreApplied = async tc => {
  const name = tc.testName
  await clearDocument(name)
  await seedRows(name, 5)

  await recordGetAll(async requests => {
    const doc = new Y.Doc()
    const heldPerLoad = /** @type {Array<{ rows: number, held: number }>} */ ([])
    // Runs inside the load, right after its rows were applied.
    doc.on('beforeObserverCalls', (/** @type {Y.Transaction} */ tr) => {
      if (tr.origin !== provider) return
      const rows = requests[requests.length - 1].result
      heldPerLoad.push({ rows: rows.length, held: rows.filter(row => row !== undefined).length })
    })
    const provider = new IndexeddbPersistence(name, doc)
    await provider.whenSynced
    t.compare(doc.getArray('t').toJSON(), [0, 1, 2, 3, 4], 'every row was applied')
    t.compare(heldPerLoad[0], { rows: 5, held: 0 }, 'hydration holds no applied row')

    // The catch-up read of a trim: rows another tab wrote meanwhile.
    const other = new Y.Doc()
    const otherProvider = new IndexeddbPersistence(name, other)
    await otherProvider.whenSynced
    other.getArray('t').push([5])
    await otherProvider.flush()
    await otherProvider.destroy()
    other.destroy()
    heldPerLoad.length = 0
    await storeState(provider, false)
    t.compare(doc.getArray('t').toJSON(), [0, 1, 2, 3, 4, 5], 'the catch-up read was applied')
    t.compare(heldPerLoad.length, 1)
    t.compare(heldPerLoad[0].held, 0, 'the catch-up read holds no applied row')

    await provider.destroy()
    doc.destroy()
  })
  await clearDocument(name)
}

/* eslint-env browser */

/**
 * Memory regression: the incremental trim must not materialise an array of
 * every tail key. It needs the tail's values only; the tail rows are the open
 * key range (lastSegKey, newKey).
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState, readSnapshot, PREFERRED_TRIM_SIZE } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as idb from 'lib0/indexeddb.js'

/**
 * @param {IndexeddbPersistence} provider
 * @return {Promise<{ keys: Array<number>, record: any }>}
 */
const readRows = async provider => {
  const db = /** @type {IDBDatabase} */ (provider.db)
  const [updates, custom] = idb.transact(db, ['updates', 'custom'], 'readonly')
  const [keys, record] = await Promise.all([
    idb.rtop(updates.getAllKeys()),
    idb.rtop(custom.get('__yidb_trim_v1'))
  ])
  return /** @type {{ keys: Array<number>, record: any }} */ ({ keys, record })
}

/**
 * Runs an incremental trim and counts getAllKeys requests on the updates store.
 *
 * @param {IndexeddbPersistence} provider
 */
const trimCountingKeyReads = async provider => {
  const proto = /** @type {any} */ (IDBObjectStore.prototype)
  const realGetAllKeys = proto.getAllKeys
  let calls = 0
  /**
   * @this {IDBObjectStore}
   * @param {...any} args
   */
  proto.getAllKeys = function (...args) {
    if (this.name === 'updates' && this.transaction.db.name === provider.name) calls++
    return realGetAllKeys.apply(this, args)
  }
  try {
    await storeState(provider, false)
  } finally {
    proto.getAllKeys = realGetAllKeys
  }
  return calls
}

/**
 * Two incremental trims in a row: neither reads the tail keys, and each one
 * replaces exactly its own tail with one delta row, keeping the base row and
 * the earlier delta row.
 *
 * @param {t.TestCase} tc
 */
export const testIncrementalTrimReadsNoTailKeys = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(tc.testName, doc)
  try {
    await provider.whenSynced
    doc.getMap('m').set('base', 0)
    await provider.flush()
    await storeState(provider, true)
    const seeded = await readRows(provider)
    t.assert(seeded.keys.length === 1, 'precondition: one base row')

    const expectedKeys = [seeded.keys[0]]
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) {
        doc.getArray('log').push([round * PREFERRED_TRIM_SIZE + i])
      }
      await provider.flush()
      const keyReads = await trimCountingKeyReads(provider)

      const { keys, record } = await readRows(provider)
      expectedKeys.push(record.lastSegKey)
      t.assert(record.baseKey === seeded.keys[0], 'precondition: the trim was incremental')
      t.compare(keys, expectedKeys, 'the tail was replaced by one delta row, earlier rows kept')
      t.assert(keyReads === 0, `the incremental trim must not read the tail keys; got ${keyReads} getAllKeys calls`)
    }

    const snapshot = await readSnapshot(tc.testName)
    const reloaded = new Y.Doc()
    Y.applyUpdate(reloaded, /** @type {Uint8Array} */ (snapshot))
    t.compare(reloaded.getMap('m').toJSON(), { base: 0 })
    t.compare(reloaded.getArray('log').toJSON(), doc.getArray('log').toJSON())
    t.assert(reloaded.getArray('log').length === 2 * PREFERRED_TRIM_SIZE)
    reloaded.destroy()
  } finally {
    await provider.destroy()
  }
}

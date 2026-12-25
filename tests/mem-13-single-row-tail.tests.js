/* eslint-env browser */

/**
 * Memory: an incremental trim whose tail is a SINGLE row (typically one big
 * coalesced row) must leave that row where it is and only move the trim
 * record past it. Reading it, adding it again under a new key and deleting
 * the old one is a pure copy.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState, PREFERRED_TRIM_SIZE } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as idb from 'lib0/indexeddb.js'

const trimStateKey = '__yidb_trim_v1'

/**
 * @param {IndexeddbPersistence} provider
 */
const readLayout = async provider => {
  const [updates, custom] = idb.transact(/** @type {IDBDatabase} */ (provider.db), ['updates', 'custom'], 'readonly')
  const keys = /** @type {Array<number>} */ (await idb.getAllKeys(updates))
  const trimState = /** @type {any} */ (await idb.get(custom, trimStateKey))
  return { keys, trimState }
}

/**
 * @param {t.TestCase} tc
 */
export const testSingleRowTailIsNotRewritten = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(tc.testName, doc, { trimSegmentRows: 100000 })
  provider._storeTimeout = 1e9 // trims are driven explicitly
  await provider.whenSynced

  // Hand-written layout: a base row, delta rows up to lastSegKey (enough
  // rows for a non-forced trim), then a tail of one large row.
  const source = new Y.Doc()
  source.getMap('m').set('base', 'x')
  const base = Y.encodeStateAsUpdate(source)
  const vector = Y.encodeStateVector(source)
  source.getMap('m').set('big', 'y'.repeat(10000))
  const big = Y.encodeStateAsUpdate(source, vector)
  const [updates, custom] = idb.transact(/** @type {IDBDatabase} */ (provider.db), ['updates', 'custom'])
  await idb.rtop(updates.clear())
  const baseKey = /** @type {number} */ (await idb.rtop(updates.add(base)))
  let lastSegKey = baseKey
  for (let i = 0; i < PREFERRED_TRIM_SIZE; i++) {
    lastSegKey = /** @type {number} */ (await idb.rtop(updates.add(base)))
  }
  const tailKey = /** @type {number} */ (await idb.rtop(updates.add(big)))
  await idb.put(custom, /** @type {any} */ ({ baseKey, lastSegKey, segBytes: 7, baseBytes: base.byteLength }), trimStateKey)

  const before = await readLayout(provider)
  await storeState(provider, false)
  const after = await readLayout(provider)

  t.assert(after.keys[after.keys.length - 1] === tailKey, `the tail row keeps its key ${tailKey} (got ${after.keys[after.keys.length - 1]})`)
  t.compare(after.keys, before.keys)
  t.compare(after.trimState, { baseKey, lastSegKey: tailKey, segBytes: 7 + big.byteLength, baseBytes: base.byteLength })
  t.assert(provider._dbref === tailKey + 1, `cursor is past the tail row (got ${provider._dbref})`)
  t.assert(provider._dbsize === before.keys.length, `row count is tracked (got ${provider._dbsize})`)

  // Later writes still fold and survive a reload.
  doc.getMap('m').set('later', 'z')
  await provider.flush()
  await storeState(provider, false)
  const expected = doc.getMap('m').toJSON()
  await provider.destroy()
  const reloaded = new Y.Doc()
  const reader = new IndexeddbPersistence(tc.testName, reloaded)
  await reader.whenSynced
  t.compare(reloaded.getMap('m').toJSON(), expected)
  await reader.destroy()
}

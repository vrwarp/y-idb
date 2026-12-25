/* eslint-env browser */

/**
 * Memory regression: a full consolidation must not keep the encoded document
 * alive for its later callbacks (delete, trim record) only to read its length.
 *
 * Checked without GC: once the add request has succeeded, IndexedDB holds its
 * own clone of the row, so the test detaches the buffer handed to `add`. A
 * later read of that buffer's byteLength then sees 0.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as idb from 'lib0/indexeddb.js'

/**
 * @param {t.TestCase} tc
 */
export const testFullConsolidationDoesNotReadFullStateAfterAdd = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(tc.testName, doc)
  provider._storeTimeout = 1e9
  await provider.whenSynced
  const arr = doc.getArray('a')
  for (let i = 0; i < 20; i++) arr.push(['value-' + i])
  await provider.flush()
  const expected = arr.toJSON()
  const expectedBytes = Y.encodeStateAsUpdate(doc).byteLength

  const realAdd = IDBObjectStore.prototype.add
  let detached = 0
  /**
   * @this {IDBObjectStore}
   * @param {any} value
   * @param {IDBValidKey} [key]
   */
  const patchedAdd = function (value, key) {
    const request = realAdd.call(this, value, key)
    request.addEventListener('success', () => {
      structuredClone(value.buffer, { transfer: [value.buffer] })
      detached++
    })
    return request
  }
  IDBObjectStore.prototype.add = patchedAdd
  try {
    await storeState(provider, true)
  } finally {
    IDBObjectStore.prototype.add = realAdd
  }
  t.assert(detached === 1, 'the full consolidation added one row')

  const [updates, custom] = idb.transact(/** @type {IDBDatabase} */ (provider.db), ['updates', 'custom'], 'readonly')
  const trimState = /** @type {any} */ (await idb.get(custom, '__yidb_trim_v1'))
  const rows = /** @type {Array<Uint8Array>} */ (await idb.getAll(updates))
  t.assert(rows.length === 1 && rows[0].byteLength === expectedBytes, 'one row holding the whole document')
  t.assert(trimState.baseBytes === expectedBytes, `baseBytes is the size of the base row (got ${trimState.baseBytes}, expected ${expectedBytes})`)
  await provider.destroy()

  const reloaded = new Y.Doc()
  const reader = new IndexeddbPersistence(tc.testName, reloaded)
  await reader.whenSynced
  t.compare(reloaded.getArray('a').toJSON(), expected)
  await reader.destroy()
}

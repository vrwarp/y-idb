/* eslint-env browser */

/**
 * Structured clone of a Uint8Array view stores its whole backing ArrayBuffer,
 * so writeSnapshot() must store a tight copy of a view into a larger buffer
 * (a sync message frame, a pooled Buffer).
 */

import * as Y from 'yjs'
import * as idb from 'lib0/indexeddb'
import * as t from 'lib0/testing.js'
import { clearDocument, readSnapshot, writeSnapshot } from '../src/y-idb.js'

/**
 * @param {t.TestCase} tc
 */
export const testSnapshotOfViewStoresNoExtraBytes = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  doc.getArray('a').push(['x', 'y'])
  const update = Y.encodeStateAsUpdate(doc)
  const frame = new Uint8Array(64 * 1024)
  frame.set(update, 16)
  const view = frame.subarray(16, 16 + update.byteLength)

  await writeSnapshot(tc.testName, view)

  const db = await idb.openDB(tc.testName, () => {})
  /** @type {Array<Uint8Array>} */
  let rows
  try {
    const [store] = idb.transact(db, ['updates'], 'readonly')
    rows = /** @type {Array<Uint8Array>} */ (await idb.getAll(store))
  } finally {
    db.close()
  }
  t.assert(rows.length === 1, 'one snapshot row')
  t.assert(rows[0].byteLength === update.byteLength, 'row holds exactly the update')
  t.assert(
    rows[0].buffer.byteLength === rows[0].byteLength,
    `row must not carry the backing buffer (buffer: ${rows[0].buffer.byteLength}, row: ${rows[0].byteLength})`
  )
  t.assert(view.byteLength === update.byteLength && frame.byteLength === 64 * 1024, 'the caller\'s buffer is left intact')

  const persisted = await readSnapshot(tc.testName)
  const doc2 = new Y.Doc()
  Y.applyUpdate(doc2, /** @type {Uint8Array} */ (persisted))
  t.compareArrays(doc2.getArray('a').toArray(), ['x', 'y'])
}

/* eslint-env browser */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import { isNode } from 'lib0/environment.js'
import { clearDocument, readSnapshot, writeSnapshot } from '../src/y-idb.js'

const CONTENT = 'some content'

/**
 * @return {Uint8Array} An update on a buffer of exactly its own size
 */
const createUpdate = () => {
  const doc = new Y.Doc()
  doc.getText('t').insert(0, CONTENT)
  const update = new Uint8Array(Y.encodeStateAsUpdate(doc))
  doc.destroy()
  return update
}

/**
 * `update` as a view in the middle of a much larger buffer, like the payload
 * of a network frame.
 *
 * @param {Uint8Array} update
 * @return {Uint8Array}
 */
const asViewOnLargerBuffer = update => {
  const frame = new Uint8Array(1 << 16).fill(0xaa)
  frame.set(update, 100)
  return frame.subarray(100, 100 + update.byteLength)
}

/**
 * Run `f` on the updates store of the existing database `name` through a raw
 * connection, resolving with the request's result once it has committed.
 *
 * @param {string} name
 * @param {function(IDBObjectStore):IDBRequest} f
 * @return {Promise<any>}
 */
const rawRequest = (name, f) => new Promise((resolve, reject) => {
  const open = indexedDB.open(name)
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    const tx = db.transaction(['updates'], 'readwrite')
    const request = f(tx.objectStore('updates'))
    tx.oncomplete = () => {
      db.close()
      resolve(request.result)
    }
    tx.onerror = tx.onabort = () => {
      db.close()
      reject(tx.error)
    }
  }
})

/**
 * @param {Uint8Array|null} bytes
 * @param {Uint8Array} expected
 */
const assertExactCopy = (bytes, expected) => {
  if (bytes === null) return t.fail('expected an update')
  t.compareArrays(Array.from(bytes), Array.from(expected), 'content is intact')
  t.compare(bytes.buffer.byteLength, expected.byteLength, 'no foreign bytes in the backing buffer')
}

/**
 * Bug: structured clone serializes the whole buffer behind a view, so
 * writeSnapshot(name, slice) persisted everything around the slice as well,
 * and every later hydration loaded it back into memory.
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotStoresOnlyTheBytesOfAView = async tc => {
  const update = createUpdate()
  const views = [asViewOnLargerBuffer(update)]
  if (isNode) {
    // slice() of a Buffer is itself a view, unlike that of a Uint8Array
    const view = views[0]
    views.push(Buffer.from(view.buffer, view.byteOffset, view.byteLength))
  }
  for (const view of views) {
    t.assert(view.buffer.byteLength > view.byteLength, 'fixture is a partial view')
    await clearDocument(tc.testName)
    await writeSnapshot(tc.testName, view)
    const rows = await rawRequest(tc.testName, store => store.getAll())
    t.compare(rows.length, 1)
    assertExactCopy(rows[0], update)
    t.compareArrays(Array.from(view), Array.from(update), 'the caller\'s view is untouched')
  }
  await clearDocument(tc.testName)
}

/**
 * Only the bytes a view covers may be copied: an update that already owns its
 * buffer goes to IndexedDB as is, without a second copy of the document.
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotDoesNotCopyAnExactlySizedUpdate = async tc => {
  await clearDocument(tc.testName)
  const update = createUpdate()
  /** @type {Array<any>} */
  const added = []
  const add = IDBObjectStore.prototype.add
  IDBObjectStore.prototype.add = function (/** @type {any} */ value, /** @type {any} */ ...key) {
    added.push(value)
    return add.call(this, value, ...key)
  }
  try {
    await writeSnapshot(tc.testName, update)
  } finally {
    IDBObjectStore.prototype.add = add
  }
  t.assert(added.length === 1 && added[0] === update, 'the update itself is handed to add()')
  await clearDocument(tc.testName)
}

/**
 * Bug: a row that an earlier version stored as a view clones back as a view
 * on the same large buffer, and readSnapshot returned it as is: a caller
 * keeping a few bytes kept the whole buffer in memory.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotDoesNotPinTheLargerBufferOfAStoredRow = async tc => {
  await clearDocument(tc.testName)
  const update = createUpdate()
  // creates the store layout; the row itself is replaced below
  await writeSnapshot(tc.testName, update)
  await rawRequest(tc.testName, store => {
    store.clear()
    return store.add(asViewOnLargerBuffer(update))
  })
  const rows = await rawRequest(tc.testName, store => store.getAll())
  t.assert(rows.length === 1 && rows[0].buffer.byteLength > rows[0].byteLength, 'fixture row is a partial view')
  assertExactCopy(await readSnapshot(tc.testName), update)
  await clearDocument(tc.testName)
}

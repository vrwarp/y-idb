/* eslint-env browser */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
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

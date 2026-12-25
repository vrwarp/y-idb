/* eslint-env browser */

/**
 * Memory regression: while nothing can be written (the db is not open yet,
 * a long debounce, failing writes) the buffer of pending updates must not
 * grow by one entry per edit. It is compacted into a merged update once it
 * would exceed MAX_BUFFERED_UPDATES, without losing any edit.
 */

import * as Y from 'yjs'
import * as idbPersistence from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

const { IndexeddbPersistence, clearDocument } = idbPersistence
const CAP = 500
const EDITS = 1600

/**
 * Makes `EDITS` edits (inserts and deletes) and returns the largest number
 * of buffered updates seen after any of them.
 *
 * @param {Y.Doc} doc
 * @param {idbPersistence.IndexeddbPersistence} persistence
 * @param {(i: number) => void} [beforeEdit]
 * @return {number}
 */
const editAndMeasure = (doc, persistence, beforeEdit = () => {}) => {
  const arr = doc.getArray('a')
  let max = 0
  for (let i = 0; i < EDITS; i++) {
    beforeEdit(i)
    if (i % 5 === 4) arr.delete(0, 1)
    else arr.push([i])
    max = Math.max(max, persistence._pendingUpdates.length)
  }
  return max
}

/**
 * @param {string} name
 * @param {Y.Doc} doc
 */
const assertReloads = async (name, doc) => {
  const reloaded = new Y.Doc()
  const persistence = new IndexeddbPersistence(name, reloaded)
  await persistence.whenSynced
  t.compare(reloaded.getArray('a').toArray(), doc.getArray('a').toArray())
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testBufferIsCappedBeforeTheDbOpens = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  const max = editAndMeasure(doc, persistence)
  await persistence.whenSynced
  await persistence.destroy()
  await assertReloads(tc.testName, doc)
  t.assert(max <= CAP, `at most ${CAP} updates may be buffered (saw ${max})`)
  t.assert(/** @type {any} */ (idbPersistence).MAX_BUFFERED_UPDATES === CAP, 'MAX_BUFFERED_UPDATES is exported')
}

/**
 * A sibling 'update' listener may detach a buffered update (transferring it
 * to a worker), which makes it impossible to merge: the cap still holds and
 * no edit is lost.
 *
 * @param {t.TestCase} tc
 */
export const testBufferIsCappedWithADetachedUpdate = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  // The debounce keeps every edit in the buffer.
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60_000 })
  persistence.on('error', () => {})
  await persistence.whenSynced
  let detach = false
  doc.on('update', (/** @type {Uint8Array} */ update) => {
    if (!detach) return
    detach = false
    structuredClone(update.buffer, { transfer: [update.buffer] })
  })
  const max = editAndMeasure(doc, persistence, i => { if (i === 100) detach = true })
  await persistence.destroy()
  await assertReloads(tc.testName, doc)
  t.assert(max <= CAP, `at most ${CAP} updates may be buffered (saw ${max})`)
}

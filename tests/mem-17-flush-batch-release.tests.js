/* eslint-env browser */

/**
 * The work closure handed to the transactionRunner may be kept long after the
 * flush committed (a queue with history, a promise that never settles). It
 * must not keep the committed batch's update bytes alive.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {t.TestCase} tc
 */
export const testCommittedFlushBatchIsReleased = async tc => {
  await clearDocument(tc.testName)
  /** @type {Array<function():Promise<any>>} */
  const works = []
  let stall = false
  /**
   * Records every work and, once `stall` is set, runs it but never settles.
   *
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = work => {
    works.push(work)
    const result = work()
    return stall ? new Promise(() => {}) : result
  }
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner, writeDebounceMs: 60000 })
  await persistence.whenSynced
  await persistence.flush()

  stall = true
  const worksBefore = works.length
  doc.getArray('a').insert(0, ['x'.repeat(10000)])
  doc.getArray('a').push(['y'])
  // the array that _flush detaches and hands to its work closure
  const batch = persistence._pendingUpdates
  t.assert(batch.length === 2, 'both edits are buffered')
  await persistence.flush()
  t.assert(works.length === worksBefore + 1, 'the flush went through the runner')
  t.assert(persistence._pendingUpdates !== batch && persistence._pendingUpdates.length === 0, 'batch was committed')
  t.assert(batch.length === 0, `committed update bytes are released (still holds ${batch.length})`)

  stall = false
  await persistence.destroy()
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compare(doc2.getArray('a').toJSON(), doc.getArray('a').toJSON())
  await persistence2.destroy()
}

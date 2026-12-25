/* eslint-env browser */

/**
 * Regression tests: what the page-hide writes (visibilitychange -> hidden /
 * pagehide) keep in memory, or leave behind in the store, must not grow with
 * the number of times the page is hidden.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as promise from 'lib0/promise.js'

/**
 * Swaps in listener-capturing lifecycle globals for the duration of `fn`, so
 * the test can hide the page the way a browser does (the node harness
 * installs no-op stubs). Providers must be constructed inside `fn`.
 *
 * @param {(fire: (type: 'visibilitychange' | 'pagehide') => void) => Promise<void>} fn
 */
const withPageLifecycle = async fn => {
  const g = /** @type {any} */ (globalThis)
  const originalAdd = g.addEventListener
  const originalRemove = g.removeEventListener
  const originalDocument = g.document
  /** @type {Map<string, Array<Function>>} */
  const listeners = new Map()
  const add = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    listeners.set(type, (listeners.get(type) || []).concat([handler]))
  }
  const remove = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    listeners.set(type, (listeners.get(type) || []).filter(h => h !== handler))
  }
  g.addEventListener = add
  g.removeEventListener = remove
  g.document = { addEventListener: add, removeEventListener: remove, visibilityState: 'hidden' }
  try {
    await fn(type => { (listeners.get(type) || []).forEach(handler => handler()) })
  } finally {
    g.addEventListener = originalAdd
    g.removeEventListener = originalRemove
    g.document = originalDocument
  }
}

/**
 * A transactionRunner that runs work at once, except while `busy`, when it
 * queues it (a lock held by someone else). `drain()` frees the lock.
 */
const createRunner = () => {
  /** @type {Array<() => void>} */
  const queue = []
  const state = {
    busy: false,
    queue,
    /**
     * @template T
     * @param {() => Promise<T>} work
     * @return {Promise<T>}
     */
    runner: work => state.busy
      ? new Promise((resolve, reject) => { queue.push(() => { work().then(resolve, reject) }) })
      : work(),
    drain: () => {
      state.busy = false
      queue.splice(0, queue.length).forEach(start => start())
    }
  }
  return state
}

/**
 * The persisted content of the `t` array, read straight from the database.
 *
 * @param {string} name
 * @return {Promise<Array<any>>}
 */
const readPersisted = async name => {
  const update = await readSnapshot(name)
  const doc = new Y.Doc()
  if (update !== null) Y.applyUpdate(doc, update)
  return doc.getArray('t').toArray()
}

/**
 * Every tab switch queued one more write in a busy transactionRunner,
 * without limit. One queued write covers everything buffered by the time it
 * starts, and the next hide after it started must queue a new one.
 *
 * @param {t.TestCase} tc
 */
export const testRepeatedHidesQueueOneWriteInBusyRunner = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const lock = createRunner()
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: lock.runner, writeDebounceMs: 60_000 })
    await persistence.whenSynced
    for (const edit of ['first', 'second']) {
      lock.busy = true
      for (let i = 0; i < 20; i++) fire('visibilitychange')
      t.compare(lock.queue.length, 1, 'one hide write must wait for the runner, not one per hide')
      // Buffered after the write was queued: it must still be written by it.
      doc.getArray('t').push([edit])
      fire('visibilitychange')
      t.compare(lock.queue.length, 1)
      lock.drain()
      await Promise.all(persistence._unloadWrites)
      await promise.wait(0)
    }
    t.compareArrays(await readPersisted(tc.testName), ['first', 'second'])
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

/**
 * A runner that settles without ever running the work (a lock timeout) must
 * not turn the hide writes off for good.
 *
 * @param {t.TestCase} tc
 */
export const testHideWritesAgainAfterRunnerDroppedOne = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    /** @type {null | (() => Promise<any>)} */
    let drop = null
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, {
      transactionRunner: work => drop ? drop() : work(),
      writeDebounceMs: 60_000
    })
    await persistence.whenSynced
    let errors = 0
    persistence.on('error', () => { errors++ })
    doc.getArray('t').push(['edit'])
    drop = () => Promise.reject(new Error('lock timeout'))
    fire('visibilitychange')
    await promise.wait(0)
    t.compare(errors, 1, 'the runner failure is reported')
    drop = () => Promise.resolve()
    fire('visibilitychange')
    await promise.wait(0)
    drop = null
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.compareArrays(await readPersisted(tc.testName), ['edit'])
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

/**
 * A page-hide write takes over the batch of a flush queued in a busy runner.
 * That flush's work stays queued until the runner gets to it, and used to
 * keep every update of the batch alive although they had been written: one
 * more batch per pagehide of a page that comes back (back/forward cache).
 *
 * @param {t.TestCase} tc
 */
export const testQueuedFlushReleasesBatchTakenOverByPageHide = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const lock = createRunner()
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: lock.runner })
    await persistence.whenSynced
    await persistence.flush()
    lock.busy = true
    doc.getArray('t').push(['edit'])
    await promise.wait(0)
    t.compare(lock.queue.length, 1, 'precondition: the flush waits for the runner')
    const take = /** @type {any} */ (persistence._takeQueuedFlush)
    /** @type {Array<Uint8Array>} */
    let batch = []
    let taken = 0
    // The very array the queued work closes over.
    // @ts-ignore
    persistence._takeQueuedFlush = () => {
      batch = take()
      taken = batch.length
      return batch
    }
    fire('pagehide')
    t.compare(taken, 1, 'precondition: the page-hide write took the batch over')
    t.compare(batch.length, 0, 'the queued flush must not keep the updates it no longer writes')
    await Promise.all(persistence._unloadWrites)
    t.compareArrays(await readPersisted(tc.testName), ['edit'])
    lock.drain()
    await persistence.destroy()
    t.compareArrays(await readPersisted(tc.testName), ['edit'])
  })
  await clearDocument(tc.testName)
}

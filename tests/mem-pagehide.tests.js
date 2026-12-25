/* eslint-env browser */

/**
 * Regression tests: what the page-hide writes (visibilitychange -> hidden /
 * pagehide) keep in memory, or leave behind in the store, must not grow with
 * the number of times the page is hidden.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as promise from 'lib0/promise.js'
import { isNode } from 'lib0/environment.js'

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
      doc.getArray('t').push([edit])
      for (let i = 0; i < 20; i++) fire('visibilitychange')
      t.compare(lock.queue.length, 1, 'one hide write must wait for the runner, not one per hide')
      // Buffered after the write was queued: it must still be written by it.
      doc.getArray('t').push([edit + ' late'])
      fire('visibilitychange')
      t.compare(lock.queue.length, 1)
      lock.drain()
      await Promise.all(persistence._unloadWrites)
      await promise.wait(0)
    }
    t.compareArrays(await readPersisted(tc.testName), ['first', 'first late', 'second', 'second late'])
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

/**
 * A write kept every add() request of its batch until the commit, although
 * only the first and the last key are read then. Finished requests in
 * between must be collectable while the transaction is still running.
 *
 * @param {t.TestCase} tc
 */
export const testBatchWriteReleasesFinishedAddRequests = async tc => {
  // needs a synchronous gc
  t.skip(!isNode)
  // @ts-ignore `import()` keeps the browser bundle free of node builtins
  const v8 = /** @type {any} */ (await import('v8'))
  // @ts-ignore
  const vm = /** @type {any} */ (await import('vm'))
  v8.setFlagsFromString('--expose_gc')
  const gc = vm.runInNewContext('gc')
  const WeakRef = /** @type {any} */ (globalThis).WeakRef
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  // No debounce: a debounced batch is merged into one row before it is added.
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  const count = 20
  for (let i = 0; i < count; i++) doc.getArray('t').push([i])

  const db = /** @type {any} */ (persistence.db)
  const originalTransaction = db.transaction
  /** @type {Array<any>} */
  const refs = []
  let alive = -1
  db.transaction = function (/** @type {Array<any>} */ ...args) {
    const tx = originalTransaction.apply(this, args)
    const originalObjectStore = tx.objectStore
    tx.objectStore = function (/** @type {string} */ name) {
      const store = originalObjectStore.call(this, name)
      const originalAdd = store.add
      store.add = function (/** @type {any} */ value) {
        const request = originalAdd.call(this, value)
        refs.push(new WeakRef(request))
        if (refs.length === count) {
          request.addEventListener('success', () => {
            gc()
            alive = refs.slice(1, -2).filter(ref => ref.deref() !== undefined).length
          })
        }
        return request
      }
      return store
    }
    return tx
  }
  await persistence.flush()
  db.transaction = originalTransaction
  t.compare(refs.length, count, 'precondition: one add() per update')
  t.compare(alive, 0, 'finished add() requests must not be held until the commit')
  // The cursor still moves past the whole batch.
  t.compare(persistence._dbsize, count)
  await persistence.destroy()
  t.compare((await readPersisted(tc.testName)).length, count)
  await clearDocument(tc.testName)
}

/**
 * With a long `writeDebounceMs`, tab switches can write every update before
 * the debounce fires. Those writes never armed a trim, so the store grew by
 * one row per update without bound, and all of it is loaded on every open.
 *
 * @param {t.TestCase} tc
 */
export const testHideWritesArmTheTrim = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 600_000 })
    await persistence.whenSynced
    for (let i = 0; i < PREFERRED_TRIM_SIZE - 1; i++) doc.getArray('t').push([i])
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId === null, 'below the threshold no trim is due')
    doc.getArray('t').push(['last'])
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId !== null, 'a hide write that fills the store must arm the trim')
    for (let i = 0; i < 200 && persistence._dbsize >= PREFERRED_TRIM_SIZE; i++) await promise.wait(50)
    t.assert(persistence._dbsize < PREFERRED_TRIM_SIZE, 'the trim must compact the store')
    await persistence.destroy()
    t.compare((await readPersisted(tc.testName)).length, PREFERRED_TRIM_SIZE)
  })
  await clearDocument(tc.testName)
}

/**
 * The same for few but large updates: page-hide writes count towards the
 * byte budget that arms a trim, like those of a flush.
 *
 * @param {t.TestCase} tc
 */
export const testLargeHideWritesArmTheTrim = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async fire => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 600_000, trimFullCompactBytes: 10_000 })
    persistence._storeTimeout = 1e9 // only whether a trim is armed matters
    await persistence.whenSynced
    doc.getMap('m').set('k', 'a'.repeat(6_000))
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId === null, 'within the budget no trim is due')
    doc.getMap('m').set('k', 'b'.repeat(6_000))
    fire('visibilitychange')
    await Promise.all(persistence._unloadWrites)
    t.assert(persistence._storeTimeoutId !== null, 'hide writes beyond the byte budget must arm the trim')
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

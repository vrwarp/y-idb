/* eslint-env browser */

/**
 * Regression tests: every visibilitychange -> hidden queued another write on
 * the transactionRunner, without bound while the runner was busy or stuck.
 * At most one such write may be queued and not yet started.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as promise from 'lib0/promise.js'

/**
 * Swaps in listener-capturing lifecycle globals for the duration of `fn`, so
 * the test can make the page hidden the way a browser does (the node harness
 * installs no-op stubs). Providers must be constructed inside `fn`.
 *
 * @param {(hidePage: () => void) => Promise<void>} fn
 */
const withPageLifecycle = async fn => {
  const g = /** @type {any} */ (globalThis)
  const originalAdd = g.addEventListener
  const originalRemove = g.removeEventListener
  const originalDocument = g.document
  /** @type {Map<string, Array<Function>>} */
  const listeners = new Map()
  const add = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    const existing = listeners.get(type) || []
    existing.push(handler)
    listeners.set(type, existing)
  }
  const remove = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    listeners.set(type, (listeners.get(type) || []).filter(h => h !== handler))
  }
  const fakeDocument = { addEventListener: add, removeEventListener: remove, visibilityState: 'visible' }
  g.addEventListener = add
  g.removeEventListener = remove
  g.document = fakeDocument
  const hidePage = () => {
    fakeDocument.visibilityState = 'hidden'
    for (const handler of (listeners.get('visibilitychange') || []).slice()) handler()
  }
  try {
    await fn(hidePage)
  } finally {
    g.addEventListener = originalAdd
    g.removeEventListener = originalRemove
    g.document = originalDocument
  }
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
  const content = doc.getArray('t').toArray()
  doc.destroy()
  return content
}

/**
 * @param {t.TestCase} tc
 */
export const testHiddenEventsQueueOneWriteOnBusyRunner = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async hidePage => {
    let busy = false
    let calls = 0
    /** @type {Array<() => void>} */
    const queued = []
    /**
     * Runs work at once, or queues it while another client holds the lock.
     *
     * @template T
     * @param {() => Promise<T>} work
     * @return {Promise<T>}
     */
    const runner = work => {
      calls++
      if (!busy) return work()
      return new Promise((resolve, reject) => {
        queued.push(() => { work().then(resolve, reject) })
      })
    }
    const release = () => {
      busy = false
      queued.splice(0).forEach(start => start())
    }
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner, writeDebounceMs: 60_000 })
    await persistence.whenSynced
    await promise.wait(50)
    const arr = doc.getArray('t')
    /** @type {Array<number>} */
    const expected = []
    const editAndHide = () => {
      expected.push(expected.length)
      arr.push([expected.length - 1])
      hidePage()
    }

    busy = true
    const before = calls
    for (let i = 0; i < 20; i++) editAndHide()
    t.assert(calls - before === 1, `20 tab switches on a busy runner must queue one write, queued ${calls - before}`)

    release()
    await promise.wait(50)
    t.compareArrays(await readPersisted(tc.testName), expected)

    // The queued write started, so the next tab switch queues again.
    busy = true
    const afterRelease = calls
    editAndHide()
    editAndHide()
    t.assert(calls - afterRelease === 1, `a new write must be queued after the previous one ran, queued ${calls - afterRelease}`)
    release()
    await promise.wait(50)
    t.compareArrays(await readPersisted(tc.testName), expected)
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

/**
 * A runner that rejects, or resolves without running the work, must not
 * leave later tab switches without a write. (Guards the fix; holds before it.)
 *
 * @param {t.TestCase} tc
 */
export const testHiddenWriteQueuesAgainAfterRunnerSkipsWork = async tc => {
  await clearDocument(tc.testName)
  await withPageLifecycle(async hidePage => {
    /** @type {'run'|'reject'|'skip'} */
    let mode = 'run'
    /**
     * @param {() => Promise<any>} work
     * @return {Promise<any>}
     */
    const runner = work => {
      if (mode === 'reject') return Promise.reject(new Error('lock lost'))
      if (mode === 'skip') return Promise.resolve()
      return work()
    }
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner, writeDebounceMs: 60_000 })
    persistence.on('error', () => {})
    await persistence.whenSynced
    await promise.wait(50)
    const arr = doc.getArray('t')
    for (const skipping of /** @type {const} */ (['reject', 'skip'])) {
      mode = skipping
      arr.push([skipping])
      hidePage()
      await promise.wait(20)
      mode = 'run'
      hidePage()
      await promise.wait(50)
      t.compareArrays(await readPersisted(tc.testName), arr.toArray())
    }
    await persistence.destroy()
  })
  await clearDocument(tc.testName)
}

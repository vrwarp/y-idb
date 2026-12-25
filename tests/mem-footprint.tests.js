/* eslint-env browser */

/**
 * Regression tests for costs that grow with the number of providers (an app
 * with subdocuments keeps one provider per subdocument).
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import { failTransaction } from './fail-transaction.js'

/**
 * Swaps in listener-capturing lifecycle globals for the duration of `fn`, so
 * the test can hide the page the way a tab switch does (the node harness
 * installs no-op stubs). Providers must be constructed inside `fn`.
 *
 * @param {(hidePage: () => void) => Promise<void>} fn
 */
const withPageLifecycle = async fn => {
  const g = /** @type {any} */ (globalThis)
  const { addEventListener, removeEventListener, document } = g
  /** @type {Set<Function>} */
  const visibilityHandlers = new Set()
  g.addEventListener = () => {}
  g.removeEventListener = () => {}
  g.document = {
    addEventListener: (/** @type {string} */ type, /** @type {Function} */ handler) => {
      if (type === 'visibilitychange') visibilityHandlers.add(handler)
    },
    removeEventListener: (/** @type {string} */ _type, /** @type {Function} */ handler) => {
      visibilityHandlers.delete(handler)
    },
    visibilityState: 'hidden'
  }
  try {
    await fn(() => { for (const handler of Array.from(visibilityHandlers)) handler() })
  } finally {
    g.addEventListener = addEventListener
    g.removeEventListener = removeEventListener
    g.document = document
  }
}

/**
 * A tab switch must not queue a transactionRunner job for a provider with
 * nothing to write: with a mutex runner each one is a lock request plus the
 * closures and promises around it, once per provider and tab switch.
 *
 * @param {t.TestCase} tc
 */
export const testHidingIdleProvidersQueuesNoRunnerJobs = async tc => {
  const names = Array.from({ length: 5 }, (_, i) => `${tc.testName}-${i}`)
  await Promise.all(names.map(name => clearDocument(name)))
  let runnerCalls = 0
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const transactionRunner = work => {
    runnerCalls++
    return work()
  }
  await withPageLifecycle(async hidePage => {
    const providers = names.map(name => new IndexeddbPersistence(name, new Y.Doc(), {
      transactionRunner,
      // Far longer than the test: only hiding the page can write.
      writeDebounceMs: 60_000
    }))
    await Promise.all(providers.map(p => p.whenSynced))

    runnerCalls = 0
    hidePage()
    t.compare(runnerCalls, 0, 'idle providers must not queue runner jobs')

    // The one provider with a buffered edit still writes it.
    providers[2].doc.getText('t').insert(0, 'edit')
    hidePage()
    t.compare(runnerCalls, 1, 'only the provider with a buffered edit uses the runner')
    const persisted = await readSnapshot(names[2])
    t.assert(persisted !== null, 'the buffered edit must be written on hide')
    const fresh = new Y.Doc()
    Y.applyUpdate(fresh, /** @type {Uint8Array} */ (persisted))
    t.compareStrings(fresh.getText('t').toString(), 'edit')

    await Promise.all(providers.map(p => p.destroy()))
  })
}

/**
 * A write whose transaction is under way leaves the buffer empty, but may
 * still fail and hand its batch back. A page hidden meanwhile must keep
 * queuing its write: the runner starts it after the failed one, ahead of the
 * backoff retry or the debounce.
 *
 * @param {string} name
 * @param {boolean} byHiding Whether hiding the page starts the failing write
 */
const checkHideDuringFailingWrite = async (name, byHiding) => {
  await clearDocument(name)
  let tail = Promise.resolve()
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const transactionRunner = work => {
    const run = tail.then(work)
    tail = run.then(() => {}, () => {})
    return run
  }
  await withPageLifecycle(async hidePage => {
    const doc = new Y.Doc()
    const provider = new IndexeddbPersistence(name, doc, { transactionRunner, writeDebounceMs: byHiding ? 60_000 : 0 })
    await provider.whenSynced
    provider.on('error', () => {})
    const db = /** @type {IDBDatabase} */ (provider.db)
    const realTransaction = db.transaction.bind(db)
    let transactions = 0
    /** @type {Promise<void>} */
    const writeAborted = new Promise(resolve => {
      db.transaction = (/** @type {any} */ stores, /** @type {any} */ mode, /** @type {any} */ options) => {
        const tx = realTransaction(stores, mode, options)
        if (++transactions === 1) {
          queueMicrotask(() => {
            failTransaction(tx)
            resolve()
          })
        }
        return tx
      }
    })
    doc.getText('t').insert(0, 'edit')
    if (byHiding) hidePage()
    await writeAborted
    t.assert(provider._pendingUpdates.length === 0, 'the failing write holds the batch')
    t.assert(byHiding ? provider._unloadWrites.size === 1 : provider._writing)
    hidePage()
    await tail
    t.compare(transactions, 2, 'the hide write ran after the failed one')
    t.compare(provider._pendingUpdates.length, 0, 'the batch was written again')
    db.transaction = realTransaction
    await provider.destroy()
    const fresh = new Y.Doc()
    Y.applyUpdate(fresh, /** @type {Uint8Array} */ (await readSnapshot(name)))
    t.compareStrings(fresh.getText('t').toString(), 'edit')
  })
}

/**
 * @param {t.TestCase} tc
 */
export const testHideDuringFailingFlushStillWritesItsBatch = tc =>
  checkHideDuringFailingWrite(tc.testName, false)

/**
 * @param {t.TestCase} tc
 */
export const testHideDuringFailingHideWriteStillWritesItsBatch = tc =>
  checkHideDuringFailingWrite(tc.testName, true)

/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {string} name
 */
const reload = async name => {
  const update = await readSnapshot(name)
  t.assert(update !== null)
  const doc = new Y.Doc()
  Y.applyUpdate(doc, /** @type {Uint8Array} */ (update))
  return doc
}

/**
 * An app may call flush() per edit. While writes fail, those calls must share
 * one drain loop instead of each polling with timers of its own.
 *
 * @param {t.TestCase} tc
 */
export const testConcurrentFlushesShareOneDrainLoop = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  let failing = false
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const transactionRunner = async work => {
    if (failing) throw new Error('runner down')
    return work()
  }
  const provider = new IndexeddbPersistence(name, doc, { transactionRunner })
  provider.on('error', () => {})
  const originalSetTimeout = globalThis.setTimeout
  try {
    await provider.whenSynced
    failing = true
    let timers = 0
    /**
     * @param {any} fn
     * @param {number} ms
     */
    const countingSetTimeout = (fn, ms) => {
      timers++
      return originalSetTimeout(fn, ms)
    }
    globalThis.setTimeout = /** @type {any} */ (countingSetTimeout)
    let resolved = 0
    const flushes = []
    for (let i = 0; i < 50; i++) {
      doc.getMap('m').set(`k${i}`, i)
      flushes.push(provider.flush().then(() => { resolved++ }))
    }
    await new Promise(resolve => originalSetTimeout(resolve, 300))
    const timersWhileFailing = timers
    globalThis.setTimeout = originalSetTimeout
    t.assert(resolved === 0, 'no flush() may resolve while its update is uncommitted')
    t.assert(timersWhileFailing < 30, `50 concurrent flush() calls armed ${timersWhileFailing} timers in 300ms`)

    failing = false
    await Promise.all(flushes)
    t.compare(resolved, 50)
    const reloaded = await reload(name)
    t.compare(reloaded.getMap('m').toJSON(), doc.getMap('m').toJSON())
  } finally {
    globalThis.setTimeout = originalSetTimeout
    failing = false
    await provider.destroy()
  }
}

/**
 * Sharing a drain loop must not hand a late caller a loop that has already
 * decided to finish: an update made right as an earlier flush() finishes,
 * followed by flush(), is committed when that second flush() resolves. The
 * edit is made at each of a range of microtask offsets from the commit, to hit
 * the gap between the loop's last check and its callers resuming.
 *
 * @param {t.TestCase} tc
 */
export const testFlushAsEarlierFlushFinishesCommitsItsUpdate = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  /**
   * @type {(() => void)|null}
   */
  let afterCommit = null
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const transactionRunner = work => {
    const result = work()
    result.then(() => {
      const hook = afterCommit
      afterCommit = null
      if (hook !== null) hook()
    })
    return result
  }
  // A long debounce: only flush() commits the edits made below.
  const provider = new IndexeddbPersistence(name, doc, { transactionRunner, writeDebounceMs: 60000 })
  try {
    await provider.whenSynced
    for (let offset = 0; offset < 30; offset++) {
      /**
       * @type {Promise<void>}
       */
      const second = new Promise(resolve => {
        afterCommit = async () => {
          for (let i = 0; i < offset; i++) await null
          doc.getMap('m').set(`late${offset}`, offset)
          await provider.flush()
          t.assert(provider._pendingUpdates.length === 0 && !provider._writing,
            `flush() resolved before its update was committed (offset ${offset})`)
          resolve()
        }
      })
      doc.getMap('m').set(`early${offset}`, offset)
      await provider.flush()
      await second
    }
    const reloaded = await reload(name)
    t.compare(reloaded.getMap('m').toJSON(), doc.getMap('m').toJSON())
  } finally {
    await provider.destroy()
  }
}

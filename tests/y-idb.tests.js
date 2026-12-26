/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, PREFERRED_TRIM_SIZE, fetchUpdates, storeState, readSnapshot, writeSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import * as promise from 'lib0/promise.js'
import * as prng from 'lib0/prng.js'
import * as idb from 'lib0/indexeddb.js'
import { runBasicExample } from '../examples/basic.js'
import { runDebounceExample } from '../examples/debounce.js'
import { runErrorHandlingExample } from '../examples/error-handling.js'
import { runDurabilityExample } from '../examples/durability.js'
import { failTransaction } from './fail-transaction.js'

/**
 * @param {t.TestCase} tc
 */
export const testPerf = async tc => {
  await t.measureTimeAsync('time to create a y-indexeddb instance', async () => {
    const ydoc = new Y.Doc()
    const provider = new IndexeddbPersistence(tc.testName, ydoc)
    await provider.whenSynced
    await provider.destroy()
  })
}

/**
 * @param {t.TestCase} tc
 */
export const testIdbUpdateAndMerge = async tc => {
  await clearDocument(tc.testName)
  const doc1 = new Y.Doc()
  const arr1 = doc1.getArray('t')
  const doc2 = new Y.Doc()
  const arr2 = doc2.getArray('t')
  arr1.insert(0, [0])
  const persistence1 = new IndexeddbPersistence(tc.testName, doc1)
  persistence1._storeTimeout = 0
  await persistence1.whenSynced
  arr1.insert(0, [1])
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  persistence2._storeTimeout = 0
  let calledObserver = false
  // @ts-ignore
  arr2.observe((event, tr) => {
    t.assert(!tr.local)
    t.assert(tr.origin === persistence2)
    calledObserver = true
  })
  await persistence2.whenSynced
  t.assert(calledObserver)
  t.assert(arr2.length === 2)
  for (let i = 2; i < PREFERRED_TRIM_SIZE + 1; i++) {
    arr1.insert(i, [i])
  }
  await promise.wait(100)
  await fetchUpdates(persistence2)
  t.assert(arr2.length === PREFERRED_TRIM_SIZE + 1)
  // Tiered trim: the fresh tail is folded into ONE delta row; rows that
  // predate the tail (the initial-state row) stay untouched until a full
  // consolidation, so the count is small but not necessarily 1.
  t.assert(persistence1._dbsize <= 3)
  await persistence1.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testIdbConcurrentMerge = async tc => {
  await clearDocument(tc.testName)
  const doc1 = new Y.Doc()
  const arr1 = doc1.getArray('t')
  const doc2 = new Y.Doc()
  const arr2 = doc2.getArray('t')
  arr1.insert(0, [0])
  const persistence1 = new IndexeddbPersistence(tc.testName, doc1)
  persistence1._storeTimeout = 0
  await persistence1.whenSynced
  arr1.insert(0, [1])
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  persistence2._storeTimeout = 0
  await persistence2.whenSynced
  t.assert(arr2.length === 2)
  arr1.insert(0, ['left'])
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 1; i++) {
    arr1.insert(i, [i])
  }
  arr2.insert(0, ['right'])
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 1; i++) {
    arr2.insert(i, [i])
  }
  await promise.wait(100)
  await fetchUpdates(persistence1)
  await fetchUpdates(persistence2)
  t.assert(persistence1._dbsize < 10)
  t.assert(persistence2._dbsize < 10)
  t.compareArrays(arr1.toArray(), arr2.toArray())
  await persistence1.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testMetaStorage = async tc => {
  await clearDocument(tc.testName)
  const ydoc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, ydoc)
  persistence.set('a', 4)
  persistence.set(4, 'meta!')
  // @ts-ignore
  persistence.set('obj', { a: 4 })
  const resA = await persistence.get('a')
  t.assert(resA === 4)
  const resB = await persistence.get(4)
  t.assert(resB === 'meta!')
  const resC = await persistence.get('obj')
  t.compareObjects(resC, { a: 4 })
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testEarlyDestroy = async tc => {
  let hasbeenSyced = false
  const ydoc = new Y.Doc()
  const indexDBProvider = new IndexeddbPersistence(tc.testName, ydoc)
  indexDBProvider.on('synced', () => {
    hasbeenSyced = true
  })
  await indexDBProvider.destroy()
  await new Promise((resolve) => setTimeout(resolve, 500))
  t.assert(!hasbeenSyced)
}

/**
 * @param {t.TestCase} tc
 */
export const testBoundedConcurrencyCoalescing = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  // Spy on transaction creation
  let txCount = 0
  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = function (storeNames, mode, options) {
    if (storeNames.includes('updates') && mode === 'readwrite') {
      txCount++
    }
    return originalTransaction.call(this, storeNames, mode, options)
  }

  // Perform multiple synchronous updates
  arr.insert(0, [1])
  arr.insert(1, [2])
  arr.insert(2, [3])

  // Wait for the microtask flush to complete
  await new Promise(resolve => setTimeout(resolve, 50))

  t.assert(txCount === 1, 'Should only create 1 transaction for all updates')
  t.assert(persistence._pendingUpdates.length === 0, 'Pending updates should be flushed')

  // Verify contents are correctly written
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1, 2, 3])

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testWriteDebounce = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 50 })
  await persistence.whenSynced

  // Spy on transaction creation
  let txCount = 0
  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = function (storeNames, mode, options) {
    if (storeNames.includes('updates') && mode === 'readwrite') {
      txCount++
    }
    return originalTransaction.call(this, storeNames, mode, options)
  }

  // Perform updates
  arr.insert(0, [1])

  // Wait a short time less than debounce
  await new Promise(resolve => setTimeout(resolve, 20))
  t.assert(txCount === 0, 'Should not have written yet because of debounce')
  t.assert(persistence._pendingUpdates.length === 1, 'Should have 1 pending update')

  // Perform another update
  arr.insert(1, [2])

  // Wait for debounce to expire
  await new Promise(resolve => setTimeout(resolve, 60))
  t.assert(txCount === 1, 'Should have flushed both updates now')
  t.assert(persistence._pendingUpdates.length === 0, 'Pending updates should be empty')

  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testErrorEmission = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  // Mock transaction failure
  const db = /** @type {IDBDatabase} */ (persistence.db)
  db.transaction = () => {
    throw new Error('Simulated write failure')
  }

  let errorEmitted = false
  persistence.on('error', () => {
    errorEmitted = true
  })

  // Trigger update
  arr.insert(0, [1])

  // Wait for the microtask flush to run
  await new Promise(resolve => setTimeout(resolve, 20))
  t.assert(errorEmitted, 'Should have emitted an error')
  t.assert(persistence._pendingUpdates.length === 1, 'Failed updates should be re-buffered')

  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testFuzzingLoad = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  const gen = tc.prng
  const numUpdates = 200

  // We perform lots of rapid concurrent updates
  for (let i = 0; i < numUpdates; i++) {
    const op = prng.int31(gen, 0, 2)
    if (op === 0) {
      const len = prng.int31(gen, 1, 5)
      const values = []
      for (let j = 0; j < len; j++) {
        values.push(prng.int31(gen, 0, 1000))
      }
      const index = prng.int31(gen, 0, arr.length)
      arr.insert(index, values)
    } else if (op === 1 && arr.length > 0) {
      const index = prng.int31(gen, 0, arr.length - 1)
      const len = prng.int31(gen, 1, Math.min(5, arr.length - index))
      arr.delete(index, len)
    } else {
      await promise.wait(prng.int31(gen, 0, 5))
    }
  }

  // Wait for all writes to flush
  await promise.wait(100)

  // Verify that the data is correctly retrieved in another persistence instance
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced

  t.compareArrays(doc.getArray('t').toArray(), doc2.getArray('t').toArray())

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testFuzzingConcurrentLoad = async tc => {
  await clearDocument(tc.testName)

  const doc1 = new Y.Doc()
  const doc2 = new Y.Doc()
  const arr1 = doc1.getArray('t')
  const arr2 = doc2.getArray('t')

  const persistence1 = new IndexeddbPersistence(tc.testName, doc1)
  await persistence1.whenSynced

  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced

  const gen = tc.prng
  const numUpdates = 100

  // Run two concurrent insertion/deletion loops with random interleaving and document syncing
  /**
   * @param {Y.Doc} doc
   * @param {Y.Array<any>} arr
   * @param {IndexeddbPersistence} persistence
   */
  const runMutations = async (doc, arr, persistence) => {
    for (let i = 0; i < numUpdates; i++) {
      const op = prng.int31(gen, 0, 2)
      if (op === 0) {
        const len = prng.int31(gen, 1, 3)
        const values = []
        for (let j = 0; j < len; j++) {
          values.push(prng.int31(gen, 0, 1000))
        }
        arr.insert(prng.int31(gen, 0, arr.length), values)
      } else if (op === 1 && arr.length > 0) {
        const index = prng.int31(gen, 0, arr.length - 1)
        const len = prng.int31(gen, 1, Math.min(3, arr.length - index))
        arr.delete(index, len)
      }

      // Randomly sync via fetchUpdates to simulate fetching concurrent changes
      if (prng.int31(gen, 0, 10) === 0) {
        await fetchUpdates(persistence)
      }

      // Random delay
      await promise.wait(prng.int31(gen, 0, 10))
    }
  }

  await Promise.all([
    runMutations(doc1, arr1, persistence1),
    runMutations(doc2, arr2, persistence2)
  ])

  // Final sync
  await promise.wait(150)
  await fetchUpdates(persistence1)
  await fetchUpdates(persistence2)

  // Both documents should converge to the exact same state
  t.compareArrays(arr1.toArray(), arr2.toArray())

  await persistence1.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testExampleBasic = async tc => {
  await runBasicExample(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  t.compareArrays(doc.getArray('tasks').toArray(), ['Buy milk', 'Read a book'])
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testExampleDebounce = async tc => {
  await runDebounceExample(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  t.assert(doc.getText('editor').toString() === 'Hello World')
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testExampleErrorHandling = async tc => {
  await runErrorHandlingExample(tc.testName)
}

/**
 * @param {t.TestCase} tc
 */
export const testExampleDurability = async tc => {
  await runDurabilityExample(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  t.compareArrays(doc.getArray('durability-store').toArray(), ['Final save state'])
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testEmptyStoreSync = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  t.assert(!isNaN(persistence._dbref), 'dbref should not be NaN')
  t.assert(persistence._dbref === 0, 'dbref should be 0 for empty store')
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testDoubleDestroy = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  const p1 = persistence.destroy()
  const p2 = persistence.destroy()
  t.assert(p1 === p2, 'should return the same cached promise')
  await p1
}

/**
 * @param {t.TestCase} tc
 */
export const testClearDataRoundTrip = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await persistence.set('meta', 'value')
  await persistence.destroy()

  // Open, check value, clear data
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  const val = await persistence2.get('meta')
  t.assert(val === 'value')
  await persistence2.clearData()

  // Open again, check value is gone
  const doc3 = new Y.Doc()
  const persistence3 = new IndexeddbPersistence(tc.testName, doc3)
  await persistence3.whenSynced
  const val2 = await persistence3.get('meta')
  t.assert(val2 === undefined)
  await persistence3.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testTrimDeletesOldKeys = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  persistence._storeTimeout = 0
  await persistence.whenSynced

  // Write enough updates to trigger trim
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 10; i++) {
    arr.insert(0, [i])
  }

  // Wait for debounced write and trim to finish
  await promise.wait(150)
  await storeState(persistence, false)

  t.assert(persistence._dbref > PREFERRED_TRIM_SIZE)
  t.assert(persistence._dbsize < 15)
  await persistence.destroy()
}

/**
 * Tiered trim: the common trim path folds the fresh tail of updates into
 * one delta row (O(new updates)) instead of re-encoding the whole document
 * (O(document)). The store then holds base + delta rows, and hydration
 * yields the identical document.
 *
 * @param {t.TestCase} tc
 */
export const testIncrementalTrimKeepsState = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const map = doc.getMap('m')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  persistence._storeTimeout = 1e9 // trims are driven explicitly below
  await persistence.whenSynced

  // First wave: the very first trim has no bookkeeping yet and
  // establishes the base row with a full consolidation.
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 20; i++) {
    map.set('k' + (i % 50), i)
  }
  await persistence.flush()
  await storeState(persistence, false)
  t.assert(persistence._dbsize === 1, 'first trim establishes the base row')

  // Second wave: incremental — ONE delta row appended, base untouched.
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 20; i++) {
    map.set('k' + (i % 50), 10000 + i)
  }
  await persistence.flush()
  await storeState(persistence, false)
  t.assert(persistence._dbsize === 2, 'second trim folds the tail into one delta row')

  // Third wave: another delta row.
  for (let i = 0; i < PREFERRED_TRIM_SIZE + 20; i++) {
    map.set('k' + (i % 50), 20000 + i)
  }
  await persistence.flush()
  await storeState(persistence, false)
  t.assert(persistence._dbsize === 3, 'third trim appends another delta row')

  // Hydration equivalence: a fresh provider sees the exact same state
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compare(doc2.getMap('m').toJSON(), map.toJSON())
  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * Tiered trim: accumulating trimSegmentRows delta rows forces a full
 * consolidation back down to a single row.
 *
 * @param {t.TestCase} tc
 */
export const testFullConsolidationAtSegmentRowCap = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc, { trimSegmentRows: 3 })
  persistence._storeTimeout = 1e9
  await persistence.whenSynced

  const sizes = []
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < PREFERRED_TRIM_SIZE + 5; i++) {
      arr.insert(0, [round * 10000 + i])
    }
    await persistence.flush()
    await storeState(persistence, false)
    sizes.push(persistence._dbsize)
    t.assert(persistence._dbsize <= persistence._trimSegmentRows)
  }
  // Expected cycle with cap 3: full(1), delta(2), delta(3), full(1)
  t.compare(sizes, [1, 2, 3, 1])

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.assert(doc2.getArray('t').length === arr.length)
  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * Tiered trim: delta bytes crossing max(trimFullCompactBytes, base row)
 * force a full consolidation, bounding the database at ~2x document size.
 *
 * @param {t.TestCase} tc
 */
export const testFullConsolidationAtByteBudget = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const map = doc.getMap('m')
  // A 1-byte budget makes EVERY post-base trim consolidate fully
  const persistence = new IndexeddbPersistence(tc.testName, doc, { trimFullCompactBytes: 1 })
  persistence._storeTimeout = 1e9
  await persistence.whenSynced

  for (let round = 0; round < 2; round++) {
    // Raw update bytes per wave (500 sets of ~60 chars, all but 20 of
    // them overwritten) far exceed the consolidated base, so the budget
    // max(1, baseBytes) is always crossed.
    for (let i = 0; i < PREFERRED_TRIM_SIZE + 5; i++) {
      map.set('k' + (i % 20), 'x'.repeat(60) + i)
    }
    await persistence.flush()
    await storeState(persistence, false)
    t.assert(persistence._dbsize === 1, 'byte budget exceeded -> full consolidation')
  }

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compare(doc2.getMap('m').toJSON(), map.toJSON())
  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * forceStore=true keeps its legacy meaning: one full-state row.
 *
 * @param {t.TestCase} tc
 */
export const testForceStoreStillConsolidates = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  persistence._storeTimeout = 0
  await persistence.whenSynced
  for (let i = 0; i < 40; i++) {
    arr.insert(0, [i])
  }
  await persistence.flush()
  await storeState(persistence, true)
  t.assert(persistence._dbsize === 1)
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testErrorRetryBackoff = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = () => {
    throw new Error('Persistent failure')
  }

  let errorCount = 0
  persistence.on('error', () => {
    errorCount++
  })

  arr.insert(0, [1])
  await promise.wait(400)
  t.assert(errorCount > 0)
  t.assert(persistence._pendingUpdates.length === 1)

  // Restore transaction capability to avoid unhandled exceptions during destroy
  db.transaction = originalTransaction
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testDelCustomStore = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await persistence.set('test-key', 'test-value')
  const val = await persistence.get('test-key')
  t.assert(val === 'test-value')
  await persistence.del('test-key')
  const valAfterDel = await persistence.get('test-key')
  t.assert(valAfterDel === undefined)
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testStoreStateAwaitable = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  const p = storeState(persistence, true)
  t.assert(p instanceof Promise)
  await p
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testDestroyDuringFetch = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  const pFetch = fetchUpdates(persistence)
  await persistence.destroy()
  await pFetch
}

/**
 * @param {t.TestCase} tc
 */
export const testDurabilityOption = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { durability: 'relaxed' })
  t.assert(persistence.durability === 'relaxed')
  await persistence.whenSynced
  doc.getArray('t').insert(0, [1])
  await promise.wait(50)
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testUnloadListenerDirect = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  // Queue an update in memory
  doc.getArray('t').insert(0, [1])
  t.assert(persistence._pendingUpdates.length === 1)

  // Trigger unload listener directly
  persistence._unloadListener()

  // Pending updates should be flushed
  t.assert(persistence._pendingUpdates.length === 0)

  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testWriteBeforeDbOpen = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)

  // Insert immediately while db is still null
  doc.getArray('t').insert(0, [1])

  // Now wait for sync
  await persistence.whenSynced

  // Verify it was written successfully
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1])

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testRetryExhaustedEvent = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  // Set low retry count to keep test fast
  persistence._maxRetries = 2

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction

  const mockTx = /** @type {any} */ ({
    objectStore: () => ({
      add: () => ({})
    }),
    error: new Error('Transaction aborted due to quota limits'),
    oncomplete: null,
    onerror: null,
    onabort: null
  })

  db.transaction = () => {
    return mockTx
  }

  let retryExhaustedCount = 0
  /** @type {any} */
  let lastError = null
  persistence.on('retry-exhausted', (/** @type {any} */ err) => {
    retryExhaustedCount++
    lastError = err
  })

  // Trigger initial write
  doc.getArray('t').insert(0, [1])

  // 1. Wait for microtask flush to run and attach onerror
  await promise.wait(50)
  t.assert(typeof mockTx.onerror === 'function')
  if (mockTx.onerror) mockTx.onerror() // retryCount becomes 1, backoff is 200ms

  // 2. Wait for 200ms backoff timeout + microtask to run the next flush
  await promise.wait(250)
  t.assert(typeof mockTx.onerror === 'function')
  if (mockTx.onerror) mockTx.onerror() // retryCount becomes 2, backoff is 400ms

  // 3. Wait for 400ms backoff timeout + microtask to run the next flush
  await promise.wait(450)
  t.assert(typeof mockTx.onerror === 'function')
  if (mockTx.onerror) mockTx.onerror() // retryCount becomes 3 > 2 (exhausted), emits event, keeps retrying (800ms)

  t.assert(retryExhaustedCount === 1)
  t.assert(lastError instanceof Error)
  t.assert(lastError.message === 'Transaction aborted due to quota limits')

  db.transaction = originalTransaction
  await persistence.destroy()
}

/**
 * Aborting a flush transaction while its add() requests are still pending
 * must not produce unhandled promise rejections (the node test harness turns
 * any unhandled rejection into a suite failure) and the updates must be
 * recovered by the retry.
 *
 * @param {t.TestCase} tc
 */
export const testAbortedFlushDoesNotLeakRejections = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  let intercepted = false
  // @ts-ignore
  db.transaction = function (storeNames, mode, options) {
    const tx = originalTransaction.call(this, storeNames, mode, options)
    if (!intercepted && storeNames.includes('updates') && mode === 'readwrite') {
      intercepted = true
      // Abort on a microtask: after _flush queued its add() requests
      // synchronously, before any of them has executed.
      queueMicrotask(() => {
        try { failTransaction(tx) } catch (e) {}
      })
    }
    return tx
  }

  doc.getArray('t').insert(0, [1])
  doc.getArray('t').insert(1, [2])
  doc.getArray('t').insert(2, [3])

  // Wait for the abort and the backoff retry against the restored db
  await promise.wait(500)
  t.assert(intercepted, 'flush transaction should have been intercepted')
  t.assert(persistence._pendingUpdates.length === 0, 'updates should be flushed by the retry')

  // Verify the data survived in a fresh instance
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1, 2, 3])

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * One aborted transaction must be handled exactly once, even though the
 * browser fires a bubbling 'error' event per pending request plus 'abort':
 * one 'error' emission, one retry-count increment, one batch re-buffer —
 * and after the retry succeeds the store must not contain duplicates.
 *
 * @param {t.TestCase} tc
 */
export const testAbortedFlushHandledOnce = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  // Let the constructor's initial-sync chain (and its trailing
  // _scheduleFlush) fully settle so it cannot race with the failure below.
  await promise.wait(50)

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  let intercepted = false
  // @ts-ignore
  db.transaction = function (storeNames, mode, options) {
    const tx = originalTransaction.call(this, storeNames, mode, options)
    if (!intercepted && storeNames.includes('updates') && mode === 'readwrite') {
      intercepted = true
      // Abort while all three add() requests are still pending so that three
      // bubbling request error events reach the transaction before 'abort'.
      queueMicrotask(() => {
        try { failTransaction(tx) } catch (e) {}
      })
    }
    return tx
  }

  let errorEvents = 0
  persistence.on('error', () => { errorEvents++ })

  doc.getArray('t').insert(0, [1])
  doc.getArray('t').insert(1, [2])
  doc.getArray('t').insert(2, [3])

  // Inspect state after the abort but before the 200ms backoff retry
  await promise.wait(50)
  t.assert(intercepted, 'flush transaction should have been intercepted')
  t.assert(errorEvents === 1, `one failure should emit one error event (got ${errorEvents})`)
  t.assert(persistence._retryCount === 1, `one failure should count as one retry (got ${persistence._retryCount})`)
  t.assert(persistence._pendingUpdates.length === 3, `batch should be re-buffered exactly once (got ${persistence._pendingUpdates.length})`)

  // Let the retry flush against the working db, then check for duplicates
  await promise.wait(500)
  t.assert(persistence._pendingUpdates.length === 0, 'retry should have flushed the batch')
  const [updatesStore] = idb.transact(db, ['updates'], 'readonly')
  const cnt = await idb.count(updatesStore)
  t.assert(cnt === 3, `store should hold exactly the 3 updates, no duplicates (got ${cnt})`)

  await persistence.destroy()
}

/**
 * If destroy() is called while a flush is in flight and that flush then
 * fails, the failed batch is re-buffered into _pendingUpdates after destroy
 * already snapshotted the queue. destroy must wait for the in-flight flush
 * to settle and persist the re-buffered batch in its final write.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyPersistsFailedInflightFlush = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await promise.wait(50)

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  /** @type {any} */
  let flushTx = null
  // @ts-ignore
  db.transaction = function (storeNames, mode, options) {
    const tx = originalTransaction.call(this, storeNames, mode, options)
    if (flushTx === null && storeNames.includes('updates') && mode === 'readwrite') {
      flushTx = tx
    }
    return tx
  }

  doc.getArray('t').insert(0, [1])
  // One microtask hop: the flush microtask queued by the insert runs first,
  // so the transaction is created but its requests have not executed yet.
  await Promise.resolve()
  t.assert(persistence._writing, 'flush should be in flight')
  const destroyPromise = persistence.destroy()
  // Fail the in-flight flush after destroy snapshotted the pending queue
  failTransaction(flushTx)
  await destroyPromise

  // The update must have been persisted by destroy's final write
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1])
  await persistence2.destroy()
}

/**
 * A failure of the debounced trim (storeState) must surface through the
 * 'error' event instead of an uncaught exception or unhandled rejection.
 *
 * @param {t.TestCase} tc
 */
export const testTrimFailureEmitsError = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await promise.wait(50)

  let errorEvents = 0
  persistence.on('error', () => { errorEvents++ })

  // Make the next flush completion schedule a trim in 100ms
  persistence._storeTimeout = 100
  persistence._dbsize = PREFERRED_TRIM_SIZE
  doc.getArray('t').insert(0, [1])

  // Let the flush complete, then break the database before the trim runs
  await promise.wait(30)
  t.assert(persistence._pendingUpdates.length === 0, 'flush should have completed')
  t.assert(errorEvents === 0, 'no error before the trim runs')
  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = () => {
    throw new Error('Simulated trim failure')
  }

  await promise.wait(250)
  t.assert(errorEvents === 1, `trim failure should emit one error event (got ${errorEvents})`)

  db.transaction = originalTransaction
  await persistence.destroy()
}

/**
 * The debounced trim must fire even while writes keep coming in faster than
 * the trim timeout — previously every flush completion reset the timer, so
 * sustained writing postponed compaction indefinitely.
 *
 * @param {t.TestCase} tc
 */
export const testTrimRunsDuringSustainedWrites = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('t')
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await promise.wait(50)

  // Pretend the store is already over the trim threshold, then keep writing
  // with gaps well below the 100ms trim timeout.
  persistence._storeTimeout = 100
  persistence._dbsize = PREFERRED_TRIM_SIZE
  for (let i = 0; i < 12; i++) {
    arr.insert(0, [i])
    await promise.wait(30)
  }

  // storeState must have run within the write loop (~360ms > 100ms timeout),
  // re-counting _dbsize down to the real number of stored records.
  t.assert(persistence._dbsize < 100, `trim should have run during sustained writes (dbsize ${persistence._dbsize})`)
  await persistence.destroy()
}

/**
 * After a flush failure, new incoming updates must not trigger an immediate
 * retry that bypasses the exponential backoff window.
 *
 * @param {t.TestCase} tc
 */
export const testBackoffNotBypassedByNewUpdates = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await promise.wait(50)

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  let txAttempts = 0
  let failOnce = true
  // @ts-ignore
  db.transaction = function (storeNames, mode, options) {
    if (storeNames.includes('updates') && mode === 'readwrite') {
      txAttempts++
      if (failOnce) {
        failOnce = false
        throw new Error('transient failure')
      }
    }
    return originalTransaction.call(this, storeNames, mode, options)
  }

  // First update fails and arms a 200ms backoff timer
  doc.getArray('t').insert(0, [1])
  await promise.wait(20)
  t.assert(txAttempts === 1, 'first flush should have been attempted')

  // A new update inside the backoff window must not flush immediately
  doc.getArray('t').insert(1, [2])
  await promise.wait(80) // now ~100ms after the failure, backoff is 200ms
  t.assert(txAttempts === 1, `no retry before the backoff expires (got ${txAttempts} attempts)`)

  // After the backoff, one retry writes both updates
  await promise.wait(200)
  t.assert(txAttempts === 2, `backoff retry should be the second attempt (got ${txAttempts})`)
  t.assert(persistence._pendingUpdates.length === 0, 'retry should have flushed both updates')

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1, 2])

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testMaxRetriesOption = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { maxRetries: 0 })
  t.assert(persistence._maxRetries === 0)
  await persistence.whenSynced
  await promise.wait(50)

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = () => {
    throw new Error('Persistent failure')
  }

  let retryExhausted = 0
  persistence.on('retry-exhausted', () => { retryExhausted++ })

  doc.getArray('t').insert(0, [1])
  await promise.wait(50)
  t.assert(retryExhausted === 1, 'with maxRetries 0 the first failure should exhaust retries')

  db.transaction = originalTransaction
  await persistence.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testTransactionRunner = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()

  /** @type {string[]} */
  const calls = []
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async work => {
    calls.push('start')
    const res = await work()
    calls.push('end')
    return res
  }

  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner })

  // Wait for initial sync
  await persistence.whenSynced
  await promise.wait(50)
  // The initial fetchUpdates should have been called!
  t.assert(calls.length === 2, 'transactionRunner should be called during sync')
  t.assert(calls[0] === 'start')
  t.assert(calls[1] === 'end')

  // Clear calls list
  calls.length = 0

  // Test set
  await persistence.set('test-key', 'value')
  t.compareArrays(calls, ['start', 'end'], 'set should be wrapped in transactionRunner')

  // Test del
  calls.length = 0
  await persistence.del('test-key')
  t.compareArrays(calls, ['start', 'end'], 'del should be wrapped in transactionRunner')

  // Test _flush (triggered by update)
  calls.length = 0
  doc.getArray('t').insert(0, [1])
  // Wait for flush to run and resolve
  await promise.wait(50)
  t.compareArrays(calls, ['start', 'end'], '_flush should be wrapped in transactionRunner')

  // Test storeState
  calls.length = 0
  await storeState(persistence, true)
  t.compareArrays(calls, ['start', 'end'], 'storeState should be wrapped in transactionRunner')

  // Test destroy
  calls.length = 0
  // queue an update to ensure destroy flushes
  doc.getArray('t').insert(0, [2])
  await persistence.destroy()
  t.compareArrays(calls, ['start', 'end'], 'destroy flush should be wrapped in transactionRunner')
}

/**
 * A transactionRunner whose returned promise rejects must not wedge the
 * provider: the batch is re-buffered, 'error' is emitted, a later flush
 * persists everything, and destroy() still resolves.
 *
 * @param {t.TestCase} tc
 */
export const testTransactionRunnerFailureRecovery = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()

  let failNext = false
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async work => {
    if (failNext) {
      failNext = false
      throw new Error('runner transient failure')
    }
    return work()
  }

  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner })
  await persistence.whenSynced
  await promise.wait(50)

  let errorEvents = 0
  persistence.on('error', () => { errorEvents++ })

  failNext = true
  doc.getArray('t').insert(0, [1])
  await promise.wait(50)
  t.assert(errorEvents === 1, 'runner failure should emit an error event')
  t.assert(!persistence._writing, '_writing must not stay stuck after a runner failure')
  t.assert(persistence._pendingUpdates.length === 1, 'failed batch should be re-buffered')

  // The backoff retry (200ms) flushes against the now-healthy runner
  await promise.wait(300)
  t.assert(persistence._pendingUpdates.length === 0, 'retry should have flushed the batch')

  const destroyOutcome = await persistence.destroy().then(() => 'resolved', () => 'rejected')
  t.assert(destroyOutcome === 'resolved', 'destroy must resolve after a recovered runner failure')

  // Verify the update was persisted
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1])
  await persistence2.destroy()
}

/**
 * A failure during the initial sync (e.g. a failing transactionRunner) must
 * surface through the 'error' event instead of an unhandled rejection, and
 * updates must still be persisted through the open connection.
 *
 * @param {t.TestCase} tc
 */
export const testInitialSyncFailureEmitsError = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()

  let failNext = true
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async work => {
    if (failNext) {
      failNext = false
      throw new Error('initial sync failure')
    }
    return work()
  }

  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner })
  let errorEvents = 0
  persistence.on('error', () => { errorEvents++ })

  await promise.wait(100)
  t.assert(errorEvents === 1, 'initial sync failure should emit an error event')
  t.assert(!persistence.synced, 'provider must not claim to be synced')

  // Updates made after the failed sync are still written
  doc.getArray('t').insert(0, [1])
  await promise.wait(100)

  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced
  t.compareArrays(doc2.getArray('t').toArray(), [1])

  await persistence.destroy()
  await persistence2.destroy()
}

/**
 * @param {t.TestCase} tc
 */
export const testTransactionRunnerSerialization = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()

  /** @type {string[]} */
  const executionOrder = []
  let tail = Promise.resolve()
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runExclusiveIdbWrite = work => {
    const run = tail.then(work, work)
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async (work) => {
    return runExclusiveIdbWrite(async () => {
      executionOrder.push('start')
      await promise.wait(10)
      const res = await work()
      executionOrder.push('end')
      return res
    })
  }

  const persistence = new IndexeddbPersistence(tc.testName, doc, { transactionRunner: runner })
  await persistence.whenSynced
  await promise.wait(50)

  executionOrder.length = 0

  // Trigger two concurrent writes (set and del)
  const p1 = persistence.set('key1', 'val1')
  const p2 = persistence.del('key1')

  await Promise.all([p1, p2])

  // They must execute sequentially, i.e., start, end, start, end
  t.compareArrays(executionOrder, ['start', 'end', 'start', 'end'])

  await persistence.destroy()
}

/**
 * Open `name` read-only WITHOUT creating stores, so assertions observe
 * exactly what the code under test persisted (not a layout we forced).
 *
 * @param {string} name
 * @return {Promise<IDBDatabase>}
 */
const openRaw = name => new Promise((resolve, reject) => {
  const request = indexedDB.open(name)
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

/**
 * Read the raw `updates` rows of database `name` through an independent
 * connection (i.e. not via the provider under test).
 *
 * @param {string} name
 * @return {Promise<Array<Uint8Array>>}
 */
const readUpdateRows = async name => {
  const db = await openRaw(name)
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['updates'], 'readonly')
      const request = tx.objectStore('updates').getAll()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

/**
 * flush() is an immediate no-op when the queue is idle.
 *
 * @param {t.TestCase} tc
 */
export const testFlushIdleNoop = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60000 })
  await persistence.whenSynced

  const rowsBefore = (await readUpdateRows(tc.testName)).length
  await persistence.flush()
  const rowsAfter = (await readUpdateRows(tc.testName)).length

  t.assert(rowsAfter === rowsBefore, 'flush() must not write when idle')
  t.assert(persistence._pendingUpdates.length === 0)
  t.assert(persistence._writing === false)
  await persistence.destroy()
}

/**
 * flush() drains pending updates durably without waiting out the debounce.
 *
 * @param {t.TestCase} tc
 */
export const testFlushDrainsPending = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  // Debounce far beyond the test horizon: only flush() can drain this.
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60000 })
  await persistence.whenSynced

  doc.getMap('m').set('pending', 'flushed')
  t.assert(persistence._pendingUpdates.length === 1)

  await persistence.flush()
  t.assert(persistence._pendingUpdates.length === 0)
  t.assert(persistence._writing === false)

  // Durable: visible to a raw read AND hydrates a fresh provider.
  t.assert((await readUpdateRows(tc.testName)).length > 0)
  await persistence.destroy()

  const docB = new Y.Doc()
  const persistenceB = new IndexeddbPersistence(tc.testName, docB)
  await persistenceB.whenSynced
  t.assert(docB.getMap('m').get('pending') === 'flushed')
  await persistenceB.destroy()
}

/**
 * flush() chains over an in-flight write and updates that arrive mid-flush.
 *
 * @param {t.TestCase} tc
 */
export const testFlushChainsInFlight = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60000 })
  await persistence.whenSynced

  doc.getMap('m').set('first', 1)
  const flushed = persistence.flush()
  // Arrives while the first batch may already be in flight — flush() must
  // not resolve until this lands too.
  doc.getMap('m').set('second', 2)
  await flushed

  t.assert(persistence._pendingUpdates.length === 0)
  t.assert(persistence._writing === false)

  await persistence.destroy()
  const docB = new Y.Doc()
  const persistenceB = new IndexeddbPersistence(tc.testName, docB)
  await persistenceB.whenSynced
  t.assert(docB.getMap('m').get('first') === 1)
  t.assert(docB.getMap('m').get('second') === 2)
  await persistenceB.destroy()
}

/**
 * flush() waits for the armed backoff retry instead of bypassing it, and
 * resolves once the write finally succeeds. (Pins the y-idb adaptation of the
 * surgery: flush() gates on `_retryTimeoutId`, the y-idb retry mechanism.)
 *
 * @param {t.TestCase} tc
 */
export const testFlushWaitsForRetryBackoff = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc, { writeDebounceMs: 60000 })
  await persistence.whenSynced

  const db = /** @type {IDBDatabase} */ (persistence.db)
  const originalTransaction = db.transaction
  db.transaction = () => { throw new Error('Simulated write failure') }

  let errorCount = 0
  persistence.on('error', () => { errorCount++ })

  doc.getMap('m').set('k', 'v')
  // Kick a flush; the underlying write fails and arms a backoff retry.
  const flushed = persistence.flush()
  await promise.wait(50)
  t.assert(errorCount > 0, 'the failing write must surface an error')
  t.assert(persistence._retryTimeoutId !== null, 'a backoff retry must be armed')
  t.assert(persistence._pendingUpdates.length === 1, 'the failed batch is re-buffered')

  // Recover: the next scheduled retry now succeeds, so flush() resolves.
  db.transaction = originalTransaction
  await flushed
  t.assert(persistence._pendingUpdates.length === 0)
  t.assert(persistence._writing === false)
  t.assert((await readUpdateRows(tc.testName)).length > 0)
  await persistence.destroy()
}

/**
 * writeSnapshot() writes one row, in this module's layout, that hydrates a
 * fresh provider byte-identically.
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotHydrates = async tc => {
  await clearDocument(tc.testName)

  const source = new Y.Doc()
  source.getMap('library').set('book-1', { title: 'Snapshot Book' })
  source.getMap('annotations').set('ann-1', 'note')
  const update = Y.encodeStateAsUpdate(source)

  await writeSnapshot(tc.testName, update)

  // The fork's own store layout, exactly one row, byte-identical.
  const db = await openRaw(tc.testName)
  t.compareArrays(Array.from(db.objectStoreNames).sort(), ['custom', 'updates'])
  db.close()
  const rows = await readUpdateRows(tc.testName)
  t.assert(rows.length === 1)
  t.compareArrays(Array.from(rows[0]), Array.from(update))

  // A real provider session hydrates to the identical doc state.
  const docB = new Y.Doc()
  const persistenceB = new IndexeddbPersistence(tc.testName, docB)
  await persistenceB.whenSynced
  t.compare(docB.getMap('library').toJSON(), source.toJSON().library)
  t.compare(docB.getMap('annotations').toJSON(), source.toJSON().annotations)
  source.destroy()
  await persistenceB.destroy()
}

/**
 * writeSnapshot() clears prior update rows (idempotent replacement).
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotClearsPrior = async tc => {
  await clearDocument(tc.testName)

  // Populate the database through a normal provider session first.
  const docA = new Y.Doc()
  const persistenceA = new IndexeddbPersistence(tc.testName, docA)
  await persistenceA.whenSynced
  docA.getMap('m').set('old', 'state')
  await persistenceA.destroy()
  t.assert((await readUpdateRows(tc.testName)).length > 0)

  const replacement = new Y.Doc()
  replacement.getMap('m').set('new', 'state')
  const update = Y.encodeStateAsUpdate(replacement)
  await writeSnapshot(tc.testName, update)

  const rows = await readUpdateRows(tc.testName)
  t.assert(rows.length === 1)
  t.compareArrays(Array.from(rows[0]), Array.from(update))

  const docB = new Y.Doc()
  const persistenceB = new IndexeddbPersistence(tc.testName, docB)
  await persistenceB.whenSynced
  t.compare(docB.getMap('m').toJSON(), { new: 'state' })
  replacement.destroy()
  await persistenceB.destroy()
}

/**
 * writeSnapshot() routes the whole write through the injected
 * transactionRunner.
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotUsesRunner = async tc => {
  await clearDocument(tc.testName)
  let runnerCalls = 0
  let workSettledInsideRunner = false
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async (work) => {
    runnerCalls++
    const result = await work()
    workSettledInsideRunner = true
    return result
  }

  const source = new Y.Doc()
  source.getMap('m').set('via', 'runner')
  await writeSnapshot(tc.testName, Y.encodeStateAsUpdate(source), { transactionRunner: runner })
  source.destroy()

  t.assert(runnerCalls === 1)
  t.assert(workSettledInsideRunner, 'work settled inside the runner')
  t.assert((await readUpdateRows(tc.testName)).length === 1)
}

/**
 * 'synced' is not emitted before the constructor's hydration transaction
 * (which carries the initial-state write) has COMMITTED.
 *
 * @param {t.TestCase} tc
 */
export const testSyncedAfterCommit = async tc => {
  await clearDocument(tc.testName)

  // Track commit state of every readwrite transaction opened on this
  // database. The 'complete' listener is attached at creation time, so it
  // runs before any oncomplete handler the implementation assigns later.
  /** @type {Array<{ committed: boolean }>} */
  const pending = []
  const realTransaction = IDBDatabase.prototype.transaction
  // @ts-ignore - override the prototype to observe every transaction's commit
  IDBDatabase.prototype.transaction = function (storeNames, mode, options) {
    const tx = realTransaction.call(this, storeNames, mode, options)
    if (this.name === tc.testName && tx.mode === 'readwrite') {
      const record = { committed: false }
      tx.addEventListener('complete', () => { record.committed = true })
      pending.push(record)
    }
    return tx
  }

  try {
    // A doc with content: the constructor must write the initial state.
    const doc = new Y.Doc()
    doc.getMap('m').set('initial', 'state')
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    await persistence.whenSynced

    // The hydration transaction (carrying the initial-state write) has
    // committed by the time whenSynced resolves…
    t.assert(pending.length > 0)
    pending.forEach(record => t.assert(record.committed === true, 'hydration tx must commit before synced'))

    // …so the initial write is durably visible to an independent read.
    const rows = await readUpdateRows(tc.testName)
    t.assert(rows.length > 0)
    const fresh = new Y.Doc()
    rows.forEach(row => Y.applyUpdate(fresh, row))
    t.assert(fresh.getMap('m').get('initial') === 'state')
    fresh.destroy()
    await persistence.destroy()
  } finally {
    IDBDatabase.prototype.transaction = realTransaction
  }
}

/**
 * synced ordering is preserved: stored updates are applied before the
 * durable emit.
 *
 * @param {t.TestCase} tc
 */
export const testSyncedOrderingPreserved = async tc => {
  await clearDocument(tc.testName)

  const docA = new Y.Doc()
  const persistenceA = new IndexeddbPersistence(tc.testName, docA)
  await persistenceA.whenSynced
  docA.getMap('m').set('stored', 'yes')
  await persistenceA.destroy()

  const docB = new Y.Doc()
  const persistenceB = new IndexeddbPersistence(tc.testName, docB)
  /** @type {unknown} */
  let contentAtEmit
  persistenceB.on('synced', () => {
    contentAtEmit = docB.getMap('m').get('stored')
  })
  await persistenceB.whenSynced
  t.assert(contentAtEmit === 'yes')
  await persistenceB.destroy()
}

/**
 * readSnapshot() resolves null for a missing or empty database.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotNullWhenEmpty = async tc => {
  await clearDocument(tc.testName)
  // Missing database: opening creates an empty one — still null.
  t.assert((await readSnapshot(tc.testName)) === null)
  // Still null on the now-existing-but-empty database.
  t.assert((await readSnapshot(tc.testName)) === null)
}

/**
 * readSnapshot() round-trips writeSnapshot byte-identically.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotRoundTrip = async tc => {
  await clearDocument(tc.testName)
  const source = new Y.Doc()
  source.getMap('library').set('book-1', { title: 'Round Trip' })
  const update = Y.encodeStateAsUpdate(source)
  source.destroy()

  await writeSnapshot(tc.testName, update)
  const read = await readSnapshot(tc.testName)
  t.assert(read !== null)
  t.compareArrays(Array.from(/** @type {Uint8Array} */ (read)), Array.from(update))
}

/**
 * readSnapshot() merges multiple update rows into the full persisted state.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotMergesRows = async tc => {
  await clearDocument(tc.testName)

  // A normal provider session leaves a snapshot row plus debounced
  // incremental rows — exactly what a staged database can hold.
  const docA = new Y.Doc()
  const persistenceA = new IndexeddbPersistence(tc.testName, docA, { writeDebounceMs: 1 })
  await persistenceA.whenSynced
  docA.getMap('m').set('first', 1)
  await persistenceA.flush()
  docA.getMap('m').set('second', 2)
  await persistenceA.flush()
  await persistenceA.destroy()
  t.assert((await readUpdateRows(tc.testName)).length > 1)

  const read = await readSnapshot(tc.testName)
  t.assert(read !== null)
  const fresh = new Y.Doc()
  Y.applyUpdate(fresh, /** @type {Uint8Array} */ (read))
  t.assert(fresh.getMap('m').get('first') === 1)
  t.assert(fresh.getMap('m').get('second') === 2)
  fresh.destroy()
}

/**
 * readSnapshot() routes the whole read through the injected
 * transactionRunner.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotUsesRunner = async tc => {
  await clearDocument(tc.testName)
  const source = new Y.Doc()
  source.getMap('m').set('via', 'runner')
  await writeSnapshot(tc.testName, Y.encodeStateAsUpdate(source))
  source.destroy()

  let runnerCalls = 0
  let workSettledInsideRunner = false
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @return {Promise<T>}
   */
  const runner = async (work) => {
    runnerCalls++
    const result = await work()
    workSettledInsideRunner = true
    return result
  }

  const read = await readSnapshot(tc.testName, { transactionRunner: runner })
  t.assert(runnerCalls === 1)
  t.assert(workSettledInsideRunner, 'work settled inside the runner')
  t.assert(read !== null)
}

/*
 * -------------------------------------------------------------------------
 * Mutation-testing driven coverage.
 *
 * The suite reached every line of y-idb.js — no uncovered mutants at all —
 * yet only killed 53% of them. What that gap means is that a great deal of
 * code ran without anything asserting on its behaviour. The tests below
 * target the specific decisions mutation testing found unverified, with a
 * bias toward the ones whose failure mode is silent data loss.
 * -------------------------------------------------------------------------
 */

/**
 * Swaps in listener-capturing globals for the duration of `fn`.
 *
 * The default harness registers `addEventListener` / `document` as no-ops,
 * so the tab-close and visibility handlers were installed and then never
 * invoked — the exact path that exists to stop pending writes being lost
 * when a tab goes away. Capturing them lets a test fire them for real.
 *
 * @param {(fire: (type: string) => void, setVisibility: (state: string) => void) => Promise<void>} fn
 */
const withCapturedLifecycle = async fn => {
  const originalAdd = globalThis.addEventListener
  const originalDocument = globalThis.document
  /** @type {Map<string, Function[]>} */
  const listeners = new Map()
  const record = (/** @type {string} */ type, /** @type {Function} */ handler) => {
    const existing = listeners.get(type) || []
    existing.push(handler)
    listeners.set(type, existing)
  }

  globalThis.addEventListener = /** @type {any} */ (record)
  globalThis.document = /** @type {any} */ ({
    addEventListener: record,
    removeEventListener: () => {},
    visibilityState: 'visible'
  })

  const fire = (/** @type {string} */ type) => {
    for (const handler of listeners.get(type) || []) handler()
  }
  const setVisibility = (/** @type {string} */ state) => {
    /** @type {any} */ (globalThis.document).visibilityState = state
  }

  try {
    await fn(fire, setVisibility)
  } finally {
    globalThis.addEventListener = originalAdd
    globalThis.document = originalDocument
  }
}

/**
 * The pagehide handler must flush buffered updates. Registration alone was
 * previously all that was checked.
 *
 * @param {t.TestCase} tc
 */
export const testPagehideFlushesPendingUpdates = async tc => {
  await clearDocument(tc.testName)
  await withCapturedLifecycle(async fire => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    await persistence.whenSynced

    doc.getArray('t').insert(0, [1, 2, 3])
    t.assert(persistence._pendingUpdates.length > 0, 'update should be buffered')

    fire('pagehide')

    t.assert(persistence._pendingUpdates.length === 0, 'pagehide must drain the buffer')
    await persistence.destroy()
  })
}

/**
 * visibilitychange must flush only when the page actually became hidden —
 * firing on every tab focus change would write on every alt-tab.
 *
 * @param {t.TestCase} tc
 */
export const testVisibilityChangeFlushesOnlyWhenHidden = async tc => {
  await clearDocument(tc.testName)
  await withCapturedLifecycle(async (fire, setVisibility) => {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    await persistence.whenSynced

    doc.getArray('t').insert(0, [1])
    const buffered = persistence._pendingUpdates.length
    t.assert(buffered > 0)

    setVisibility('visible')
    fire('visibilitychange')
    t.assert(persistence._pendingUpdates.length === buffered, 'visible must not flush')

    setVisibility('hidden')
    fire('visibilitychange')
    t.assert(persistence._pendingUpdates.length === 0, 'hidden must flush')

    await persistence.destroy()
  })
}

/**
 * The unload flush must be a no-op when there is nothing buffered, rather
 * than opening an empty transaction on every tab switch.
 *
 * @param {t.TestCase} tc
 */
export const testUnloadListenerNoOpWhenEmpty = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  t.assert(persistence._pendingUpdates.length === 0)
  persistence._unloadListener()
  t.assert(persistence._pendingUpdates.length === 0)

  await persistence.destroy()
}

/**
 * If the unload transaction cannot even be opened, the batch must go back
 * into the buffer — dropping it loses the user's last edits.
 *
 * @param {t.TestCase} tc
 */
export const testUnloadRestoresBatchWhenTransactionThrows = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, [1])
  const buffered = persistence._pendingUpdates.length
  t.assert(buffered > 0)

  const realDb = persistence.db
  persistence.db = /** @type {any} */ ({
    transaction: () => { throw new Error('db closing') }
  })
  persistence._unloadListener()

  t.assert(persistence._pendingUpdates.length === buffered, 'batch must be restored, not dropped')

  persistence.db = realDb
  await persistence.destroy()
}

/**
 * A destroyed persistence must NOT restore the batch — it is shutting down
 * and the buffer is about to be discarded either way.
 *
 * @param {t.TestCase} tc
 */
export const testUnloadDoesNotRestoreAfterDestroy = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, [1])
  persistence._destroyed = true
  persistence.db = /** @type {any} */ ({
    transaction: () => { throw new Error('db closing') }
  })
  persistence._unloadListener()

  t.assert(persistence._pendingUpdates.length === 0, 'destroyed instance must not re-buffer')
  persistence._destroyed = false
  await persistence.destroy()
}

/**
 * The unload flush needs an open database; with none it must leave the
 * buffer untouched so a later flush can still write it.
 *
 * @param {t.TestCase} tc
 */
export const testUnloadKeepsBufferWithoutDb = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, [1])
  const buffered = persistence._pendingUpdates.length
  const realDb = persistence.db
  persistence.db = null
  persistence._unloadListener()

  t.assert(persistence._pendingUpdates.length === buffered, 'no db means keep the buffer')

  persistence.db = realDb
  await persistence.destroy()
}

/**
 * `_dbref` after a fetch must sit one past the last key, and must be 0 for
 * an empty store. Both the null and the undefined form of "no rows" have
 * to land on 0 — one of them slipping through leaves _dbref as NaN and the
 * next fetch re-applies every row.
 *
 * @param {t.TestCase} tc
 */
export const testDbRefAdvancesPastLastKey = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  t.assert(persistence._dbref === 0, 'empty store starts at 0')

  doc.getArray('t').insert(0, [1])
  await persistence.flush()
  await fetchUpdates(persistence)

  t.assert(Number.isInteger(persistence._dbref), '_dbref must stay an integer')
  t.assert(persistence._dbref > 0, '_dbref must advance past written rows')

  const before = persistence._dbref
  await fetchUpdates(persistence)
  t.assert(persistence._dbref === before, 'a second fetch with no new rows must not move _dbref')

  await persistence.destroy()
}

/**
 * readSnapshot/writeSnapshot must reject with the transaction's own error
 * when there is one, and still reject with a descriptive fallback when the
 * transaction reports none.
 *
 * @param {t.TestCase} tc
 */
export const testSnapshotRejectionCarriesTransactionError = async tc => {
  await clearDocument(tc.testName)

  const failing = new Error('explicit tx failure')
  const runnerWithError = () => { throw failing }

  let readErr = null
  try {
    await readSnapshot(tc.testName, { transactionRunner: runnerWithError })
  } catch (e) { readErr = e }
  t.assert(readErr === failing, 'readSnapshot must surface the underlying error')

  let writeErr = null
  try {
    await writeSnapshot(tc.testName, new Uint8Array([1]), { transactionRunner: runnerWithError })
  } catch (e) { writeErr = e }
  t.assert(writeErr === failing, 'writeSnapshot must surface the underlying error')
}

/**
 * A trim must be scheduled once the row count reaches the threshold, and a
 * pending trim timer must not be reset by later writes — resetting it under
 * sustained writes postpones the trim forever and the store grows unbounded.
 *
 * @param {t.TestCase} tc
 */
export const testTrimTimerIsNotResetBySubsequentWrites = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  persistence._dbsize = PREFERRED_TRIM_SIZE
  doc.getArray('t').insert(0, [1])
  await persistence.flush()

  const firstTimer = persistence._storeTimeoutId
  t.assert(firstTimer !== null, 'reaching the threshold must arm a trim')

  doc.getArray('t').insert(0, [2])
  await persistence.flush()

  t.assert(
    persistence._storeTimeoutId === firstTimer,
    'a pending trim timer must survive later writes'
  )

  await persistence.destroy()
}

/**
 * Below the threshold no trim is armed at all.
 *
 * @param {t.TestCase} tc
 */
export const testNoTrimBelowThreshold = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  persistence._dbsize = PREFERRED_TRIM_SIZE - 2
  doc.getArray('t').insert(0, [1])
  await persistence.flush()

  t.assert(persistence._storeTimeoutId === null, 'below the threshold must not arm a trim')

  await persistence.destroy()
}

/**
 * A flush must not be scheduled while a retry backoff is armed — doing so
 * bypasses the backoff and hammers a failing database.
 *
 * @param {t.TestCase} tc
 */
export const testScheduleFlushRespectsRetryBackoff = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  persistence._retryTimeoutId = setTimeout(() => {}, 10_000)
  persistence._flushScheduled = false
  persistence._pendingUpdates.push(new Uint8Array([1]))
  persistence._scheduleFlush()

  t.assert(persistence._flushScheduled === false, 'backoff must suppress scheduling')

  clearTimeout(persistence._retryTimeoutId)
  persistence._retryTimeoutId = null
  persistence._pendingUpdates.length = 0
  await persistence.destroy()
}

/**
 * _scheduleFlush must bail on each of its guard conditions independently.
 *
 * @param {t.TestCase} tc
 */
export const testScheduleFlushGuards = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  // Nothing buffered.
  persistence._flushScheduled = false
  persistence._scheduleFlush()
  t.assert(persistence._flushScheduled === false, 'empty buffer must not schedule')

  // Already writing.
  persistence._pendingUpdates.push(new Uint8Array([1]))
  persistence._writing = true
  persistence._scheduleFlush()
  t.assert(persistence._flushScheduled === false, 'an in-flight write must not schedule')
  persistence._writing = false

  // Destroyed.
  persistence._destroyed = true
  persistence._scheduleFlush()
  t.assert(persistence._flushScheduled === false, 'a destroyed instance must not schedule')
  persistence._destroyed = false

  persistence._pendingUpdates.length = 0
  await persistence.destroy()
}

/**
 * destroy() must unregister both lifecycle listeners. Leaving them attached
 * keeps the instance (and its document) reachable for the page's lifetime,
 * and a later pagehide would run a flush against a closed database.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyRemovesLifecycleListeners = async tc => {
  await clearDocument(tc.testName)
  const originalAdd = globalThis.addEventListener
  const originalRemove = globalThis.removeEventListener
  const originalDocument = globalThis.document
  /** @type {string[]} */
  const removed = []

  globalThis.addEventListener = () => {}
  globalThis.removeEventListener = (/** @type {string} */ type) => { removed.push(`window:${type}`) }
  globalThis.document = /** @type {any} */ ({
    addEventListener: () => {},
    removeEventListener: (/** @type {string} */ type) => { removed.push(`document:${type}`) },
    visibilityState: 'visible'
  })

  try {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    await persistence.whenSynced
    await persistence.destroy()

    t.assert(removed.includes('window:pagehide'), 'pagehide listener must be removed')
    t.assert(removed.includes('document:visibilitychange'), 'visibilitychange listener must be removed')
  } finally {
    globalThis.addEventListener = originalAdd
    globalThis.removeEventListener = originalRemove
    globalThis.document = originalDocument
  }
}

/**
 * With no `document` in the environment (a worker), destroy must not try to
 * remove a visibility listener it never registered.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyWithoutDocumentGlobal = async tc => {
  await clearDocument(tc.testName)
  const originalDocument = globalThis.document

  delete (/** @type {any} */ (globalThis).document)
  try {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    await persistence.whenSynced
    t.assert(persistence._visibilityListener === undefined, 'no document means no visibility listener')
    await persistence.destroy()
    t.assert(persistence._destroyed === true)
  } finally {
    globalThis.document = originalDocument
  }
}

/**
 * destroy() must clear all pending timers. A surviving trim or retry timer
 * fires against a closed database after teardown; a surviving debounce timer
 * keeps the destroyed provider reachable until it fires.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyClearsPendingTimers = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  persistence._storeTimeoutId = setTimeout(() => {}, 10_000)
  persistence._retryTimeoutId = setTimeout(() => {}, 10_000)
  persistence._debounceTimeoutId = setTimeout(() => {}, 10_000)

  await persistence.destroy()

  t.assert(persistence._storeTimeoutId === null, 'trim timer must be cleared')
  t.assert(persistence._retryTimeoutId === null, 'retry timer must be cleared')
  t.assert(persistence._debounceTimeoutId === null, 'debounce timer must be cleared')
}

/**
 * destroy() is idempotent and returns the same promise, so concurrent
 * teardown paths (an explicit call plus the doc's own destroy event) do not
 * run the final flush twice.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyReturnsSamePromise = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  const first = persistence.destroy()
  const second = persistence.destroy()

  t.assert(first === second, 'destroy must return the same promise')
  await first
}

/**
 * The final flush at teardown must write whatever is still buffered — this
 * is the last chance for those edits to reach disk.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyFlushesBufferedUpdates = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, ['written-at-teardown'])
  t.assert(persistence._pendingUpdates.length > 0)
  await persistence.destroy()

  // Reopen and confirm the edit survived.
  const doc2 = new Y.Doc()
  const persistence2 = new IndexeddbPersistence(tc.testName, doc2)
  await persistence2.whenSynced

  t.compare(doc2.getArray('t').toArray(), ['written-at-teardown'])
  await persistence2.destroy()
}

/**
 * With nothing buffered, teardown must not open a write transaction at all.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyWithEmptyBufferDoesNotWrite = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  let opened = 0
  const realDb = /** @type {IDBDatabase} */ (persistence.db)
  persistence.db = /** @type {any} */ ({
    transaction: (/** @type {any[]} */ ...args) => {
      opened += 1
      return realDb.transaction(...(/** @type {[string[]]} */ (args)))
    }
  })
  t.assert(persistence._pendingUpdates.length === 0)

  await persistence.destroy()
  t.assert(opened === 0, 'an empty buffer must not open a transaction at teardown')
}

/**
 * A failure during the teardown write must surface as an 'error' event
 * rather than rejecting destroy() — callers await destroy during unmount
 * and an unhandled rejection there takes down the caller.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyEmitsErrorInsteadOfRejecting = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  /** @type {any[]} */
  const errors = []
  persistence.on('error', (/** @type {any} */ err) => { errors.push(err) })

  doc.getArray('t').insert(0, [1])
  persistence.db = /** @type {any} */ ({
    transaction: () => { throw new Error('teardown write failed') }
  })

  await persistence.destroy()

  t.assert(errors.length > 0, 'the failure must be emitted')
  t.assert(String(errors[0]).includes('teardown write failed'))
}

/**
 * fetchUpdates must invoke the after-callback, and must tolerate its
 * absence — both call sites rely on the optional form.
 *
 * @param {t.TestCase} tc
 */
export const testFetchUpdatesCallbacks = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, [1])
  await persistence.flush()

  let before = 0
  let after = 0
  await fetchUpdates(persistence, () => { before += 1 }, () => { after += 1 })

  t.assert(before === 1, 'before-callback must run exactly once')
  t.assert(after === 1, 'after-callback must run exactly once')

  // Absent callbacks must not throw.
  await fetchUpdates(persistence)

  await persistence.destroy()
}

/**
 * storeState on a destroyed instance must be a no-op rather than writing.
 *
 * @param {t.TestCase} tc
 */
export const testStoreStateAfterDestroyIsNoOp = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced
  await persistence.destroy()

  // Must resolve rather than throwing against the closed database.
  await storeState(persistence, true)
  t.assert(persistence._destroyed === true)
}

/**
 * readSnapshot signals "nothing stored" with null rather than an empty
 * update or a throw, so a first launch is not an error path — and callers
 * must branch on null rather than handing the result straight to
 * Y.applyUpdate.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotOnFreshDatabase = async tc => {
  await clearDocument(tc.testName)

  t.assert(await readSnapshot(tc.testName) === null, 'a fresh database reads back as null')
}

/**
 * Once a single row exists it is returned as-is; several rows are merged
 * into one update. Both shapes must apply cleanly.
 *
 * @param {t.TestCase} tc
 */
export const testReadSnapshotMergesMultipleRows = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(tc.testName, doc)
  await persistence.whenSynced

  doc.getArray('t').insert(0, ['one'])
  await persistence.flush()

  const single = await readSnapshot(tc.testName)
  t.assert(single instanceof Uint8Array, 'a single row comes back as an update')

  doc.getArray('t').insert(1, ['two'])
  await persistence.flush()

  const merged = await readSnapshot(tc.testName)
  const restored = new Y.Doc()
  Y.applyUpdate(restored, /** @type {Uint8Array} */ (merged))

  t.compare(restored.getArray('t').toArray(), ['one', 'two'], 'multiple rows must merge')

  await persistence.destroy()
}

/**
 * writeSnapshot then readSnapshot must round-trip, and the write must
 * replace rather than append — otherwise the store grows on every save.
 *
 * @param {t.TestCase} tc
 */
export const testWriteSnapshotReplacesPrevious = async tc => {
  await clearDocument(tc.testName)

  const first = new Y.Doc()
  first.getArray('t').insert(0, ['one'])
  await writeSnapshot(tc.testName, Y.encodeStateAsUpdate(first))

  const second = new Y.Doc()
  second.getArray('t').insert(0, ['two'])
  await writeSnapshot(tc.testName, Y.encodeStateAsUpdate(second))

  const restored = new Y.Doc()
  Y.applyUpdate(restored, /** @type {Uint8Array} */ (await readSnapshot(tc.testName)))

  t.compare(restored.getArray('t').toArray(), ['two'], 'the latest snapshot must win')
}

/* eslint-env browser */

/**
 * `addBatch` needs only its first and last add() requests to move the read
 * cursor `_dbref` past a batch. Holding fewer requests must not change the
 * cursor: after a multi-update batch it is one past the batch's last row.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {IndexeddbPersistence} provider
 * @return {Promise<Array<number>>} keys of the updates store
 */
const rowKeys = provider => new Promise((resolve, reject) => {
  const db = /** @type {IDBDatabase} */ (provider.db)
  const req = db.transaction(['updates'], 'readonly').objectStore('updates').getAllKeys()
  req.onsuccess = () => resolve(/** @type {Array<number>} */ (req.result))
  req.onerror = () => reject(req.error)
})

/**
 * A provider whose cursor already sits at the next key (a trim has run).
 *
 * @param {string} name
 * @param {object} [opts]
 * @param {number} [opts.writeDebounceMs]
 */
const openSeeded = async (name, opts) => {
  await clearDocument(name)
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc, opts)
  await provider.whenSynced
  doc.getArray('log').push([0])
  await provider.flush()
  await storeState(provider, true)
  return { doc, provider }
}

/**
 * @param {string} name
 * @return {Promise<Array<any>>}
 */
const reload = async name => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, /** @type {Uint8Array} */ (await readSnapshot(name)))
  const log = doc.getArray('log').toArray()
  doc.destroy()
  return log
}

/**
 * @param {t.TestCase} tc
 */
export const testCursorAdvancesPastFlushedBatches = async tc => {
  const { doc, provider } = await openSeeded(tc.testName)
  try {
    let next = 1
    for (const size of [1, 2, 7]) {
      const before = (await rowKeys(provider)).length
      for (let i = 0; i < size; i++) doc.getArray('log').push([next++])
      await provider.flush()
      const keys = await rowKeys(provider)
      t.assert(keys.length === before + size, 'one row per update')
      t.assert(provider._dbref === keys[keys.length - 1] + 1, `cursor is past a batch of ${size}`)
    }
    t.compare(await reload(tc.testName), Array.from({ length: next }, (_, i) => i), 'every edit persisted in order')
  } finally {
    await provider.destroy()
  }
}

/**
 * @param {t.TestCase} tc
 */
export const testCursorAdvancesPastPageHideBatch = async tc => {
  // Long debounce: the page-hide write takes the batch, not the flusher.
  const { doc, provider } = await openSeeded(tc.testName, { writeDebounceMs: 60000 })
  try {
    for (let i = 1; i <= 5; i++) doc.getArray('log').push([i])
    await provider._unloadListener()
    const keys = await rowKeys(provider)
    t.assert(provider._pendingUpdates.length === 0, 'the page-hide write took the batch')
    t.assert(provider._dbref === keys[keys.length - 1] + 1, 'cursor is past the batch')
    t.compare(await reload(tc.testName), [0, 1, 2, 3, 4, 5], 'every edit persisted in order')
  } finally {
    await provider.destroy()
  }
}

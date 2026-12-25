/* eslint-env browser */

/**
 * Regression tests: hydration must not store content twice. Every redundant
 * row is read into memory by the next load.
 */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'

/**
 * Large enough for hydration to compare it to the stored rows.
 */
const BIG = 'x'.repeat(5000)

/**
 * @param {string} name
 * @param {(store: IDBObjectStore) => IDBRequest} request
 * @return {Promise<any>}
 */
const onUpdatesStore = (name, request) => new Promise((resolve, reject) => {
  const open = indexedDB.open(name)
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    const tx = db.transaction(['updates'], 'readwrite')
    const req = request(tx.objectStore('updates'))
    tx.oncomplete = () => {
      db.close()
      resolve(req.result)
    }
    tx.onabort = () => reject(tx.error)
  }
})

/**
 * @param {string} name
 * @return {Promise<Array<Uint8Array>>}
 */
const storedRows = name => onUpdatesStore(name, store => store.getAll())

/**
 * Attach a provider to `doc`, wait until it synced and detach it again.
 *
 * @param {string} name
 * @param {Y.Doc} doc
 */
const attachOnce = async (name, doc) => {
  const persistence = new IndexeddbPersistence(name, doc)
  await persistence.whenSynced
  await persistence.destroy()
}

/**
 * @param {string} name
 * @return {Promise<Y.Doc>} What a page reload loads
 */
const reload = async name => {
  const doc = new Y.Doc()
  await attachOnce(name, doc)
  return doc
}

/**
 * @param {string} name
 * @param {Y.Doc} doc
 */
const compareReload = async (name, doc) => {
  const reloaded = await reload(name)
  t.compare(reloaded.getText('t').toString(), doc.getText('t').toString(), 'the reloaded text matches')
  t.compare(Y.encodeStateVector(reloaded).length, Y.encodeStateVector(doc).length, 'no client is missing')
  t.assert(reloaded.store.pendingStructs === null && reloaded.store.pendingDs === null, 'nothing is left dangling')
  reloaded.destroy()
}

/**
 * Re-attaching to a doc the stored rows already hold, deletions and a second
 * client's edits included, writes nothing.
 *
 * @param {t.TestCase} tc
 */
export const testReattachStoresNoCopyOfAStoredDoc = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(name, doc)
  await persistence.whenSynced
  doc.getText('t').insert(0, BIG)
  await persistence.flush()
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
  peer.getText('t').insert(10, 'peer')
  peer.getText('t').delete(100, 50)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)))
  await persistence.flush()
  doc.getText('t').delete(5, 3)
  await persistence.destroy()

  const before = await storedRows(name)
  for (let i = 0; i < 3; i++) await attachOnce(name, doc)
  const after = await storedRows(name)
  t.compare(after.length, before.length, 're-attaching adds no row')
  await compareReload(name, doc)
}

/**
 * Edits made while no provider was attached are stored on re-attach, without
 * the rest of the doc.
 *
 * @param {t.TestCase} tc
 */
export const testReattachStoresOnlyWhatWasEditedWhileDetached = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  doc.getText('t').insert(0, BIG)
  await attachOnce(name, doc)

  doc.getText('t').insert(3, 'inserted')
  await attachOnce(name, doc)
  let rows = await storedRows(name)
  t.compare(rows.length, 2)
  t.assert(rows[1].length < 200, 'the insert is stored without the rest of the doc')
  await compareReload(name, doc)

  // Adds no struct: only the delete set tells the doc from the rows.
  doc.getText('t').delete(20, 7)
  await attachOnce(name, doc)
  rows = await storedRows(name)
  t.compare(rows.length, 3, 'a mere deletion is stored too')
  t.assert(rows[2].length < 200, 'the deletion is stored without the rest of the doc')
  await compareReload(name, doc)
}

/**
 * Stored rows with a gap (an update in the middle never made it to the
 * database) do not count as holding what comes after the gap or in it.
 *
 * @param {t.TestCase} tc
 */
export const testReattachFillsAGapInTheStoredRows = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  /** @type {Array<Uint8Array>} */
  const updates = []
  doc.on('update', /** @param {Uint8Array} update */ update => { updates.push(update) })
  doc.getText('t').insert(0, BIG)
  doc.getText('t').insert(5000, 'middle')
  doc.getText('t').insert(5006, 'end')
  await attachOnce(name, new Y.Doc())
  await onUpdatesStore(name, store => {
    store.add(updates[0])
    return store.add(updates[2])
  })

  await attachOnce(name, doc)
  await compareReload(name, doc)
}

/**
 * A stored row that cannot be decoded proves nothing: the whole doc is
 * written.
 *
 * @param {t.TestCase} tc
 */
export const testReattachStoresTheWholeDocNextToACorruptRow = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  doc.getText('t').insert(0, BIG)
  await attachOnce(name, new Y.Doc())
  await onUpdatesStore(name, store => store.add(Y.encodeStateAsUpdate(doc).slice(0, 2000)))

  const persistence = new IndexeddbPersistence(name, doc)
  persistence.on('error', () => {})
  await persistence.whenSynced
  await persistence.destroy()
  const rows = await storedRows(name)
  const reloaded = new Y.Doc()
  Y.applyUpdate(reloaded, rows[rows.length - 1])
  t.compare(reloaded.getText('t').toString(), BIG)
}

/**
 * An edit made before hydration read the store is part of the initial state
 * hydration writes; one made after that is not, and must still be flushed.
 *
 * @param {t.TestCase} tc
 */
export const testEditBufferedBeforeHydrationIsStoredOnce = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(name, doc)
  doc.getText('t').insert(0, 'early')
  await persistence.whenSynced
  t.compare(persistence._pendingUpdates.length, 0, 'the committed edit is no longer buffered')
  await persistence.flush()
  t.compare((await storedRows(name)).length, 1, 'the edit is stored once')
  doc.getText('t').insert(5, ' late')
  await persistence.destroy()
  t.compare((await storedRows(name)).length, 2)
  await compareReload(name, doc)
}

/**
 * The hydration transaction aborts: the edit buffered before it was not
 * stored with the initial state and must stay buffered. An edit made while
 * the transaction was running must survive its commit, too.
 *
 * @param {t.TestCase} tc
 */
export const testEditBufferedBeforeHydrationOutlivesItsAbort = async tc => {
  for (const abort of [true, false]) {
    const name = tc.testName + abort
    await clearDocument(name)
    const doc = new Y.Doc()
    const realAdd = IDBObjectStore.prototype.add
    // @ts-ignore - override the prototype to act on the initial-state write
    IDBObjectStore.prototype.add = function (value) {
      const request = realAdd.call(this, value)
      if (this.transaction.db.name === name) {
        IDBObjectStore.prototype.add = realAdd
        request.addEventListener('success', () => {
          doc.getText('t').insert(5, ' during')
          if (abort) this.transaction.abort()
        })
      }
      return request
    }
    try {
      const persistence = new IndexeddbPersistence(name, doc)
      persistence.on('error', () => {})
      doc.getText('t').insert(0, 'early')
      await persistence.whenSynced
      await persistence.flush()
      await persistence.destroy()
    } finally {
      IDBObjectStore.prototype.add = realAdd
    }
    t.compare(doc.getText('t').toString(), 'early during')
    await compareReload(name, doc)
  }
}

/**
 * The same when the transaction fails at commit, e.g. for lack of quota. No
 * request fails then, so nothing has flushed the buffer by the time the
 * abort is handled: dropping the edit there would lose it.
 *
 * @param {t.TestCase} tc
 */
export const testEditBufferedBeforeHydrationOutlivesAnAbortAtCommit = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const realCount = IDBObjectStore.prototype.count
  let aborted = false
  // @ts-ignore - count() is the last request of the hydration transaction
  IDBObjectStore.prototype.count = function (...args) {
    // @ts-ignore
    const request = realCount.apply(this, args)
    if (!aborted && this.transaction.db.name === tc.testName) {
      aborted = true
      request.addEventListener('success', () => this.transaction.abort())
    }
    return request
  }
  try {
    const persistence = new IndexeddbPersistence(tc.testName, doc)
    persistence.on('error', () => {})
    doc.getText('t').insert(0, 'early')
    await persistence.whenSynced
    await persistence.flush()
    await persistence.destroy()
  } finally {
    IDBObjectStore.prototype.count = realCount
  }
  t.assert(aborted, 'precondition: the hydration transaction was aborted')
  await compareReload(tc.testName, doc)
}

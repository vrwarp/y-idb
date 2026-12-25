/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, readSnapshot, writeSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * Run `fn` while recording every listener added to the global scope for
 * `type`. The global `addEventListener` is restored afterwards.
 *
 * @param {string} type
 * @param {(added: Array<any>) => Promise<void>} fn
 */
const withGlobalListenersRecorded = async (type, fn) => {
  const scope = /** @type {any} */ (globalThis)
  const descriptor = Object.getOwnPropertyDescriptor(scope, 'addEventListener')
  const real = scope.addEventListener
  /** @type {Array<any>} */
  const added = []
  Object.defineProperty(scope, 'addEventListener', {
    configurable: true,
    writable: true,
    value: function (/** @type {string} */ eventType, /** @type {any[]} */ ...rest) {
      if (eventType === type) added.push(rest[0])
      return real === undefined ? undefined : real.call(scope, eventType, ...rest)
    }
  })
  try {
    await fn(added)
  } finally {
    if (descriptor === undefined) {
      delete scope.addEventListener
    } else {
      Object.defineProperty(scope, 'addEventListener', descriptor)
    }
  }
}

/**
 * Opening a connection must not register a window 'unload' listener: nothing
 * ever removed it, so each one kept its closed connection in memory for the
 * life of the page (and kept the page out of the back/forward cache).
 *
 * @param {t.TestCase} tc
 */
export const testOpeningAddsNoUnloadListener = async tc => {
  const name = tc.testName
  await clearDocument(name)
  await withGlobalListenersRecorded('unload', async added => {
    const doc = new Y.Doc()
    doc.getMap('m').set('k', 1)
    const persistence = new IndexeddbPersistence(name, doc)
    await persistence.whenSynced
    await persistence.destroy()
    t.compare(added.length, 0, 'a provider adds no unload listener')
    await writeSnapshot(name, Y.encodeStateAsUpdate(doc))
    t.assert(await readSnapshot(name) !== null, 'the snapshot was stored')
    t.compare(added.length, 0, 'the snapshot functions add no unload listener')
  })
  await clearDocument(name)
}

/**
 * The connection must still give way to another one that deletes the
 * database; if it did not, the deletion would be blocked until destroy().
 *
 * @param {t.TestCase} tc
 */
export const testConnectionStillClosesOnVersionChange = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const persistence = new IndexeddbPersistence(name, new Y.Doc())
  await persistence.whenSynced
  let blocked = false
  await new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name)
    request.onblocked = () => { blocked = true }
    request.onsuccess = () => resolve(undefined)
    request.onerror = () => reject(request.error)
  })
  t.assert(!blocked, 'the open provider must not block the deletion')
  await persistence.destroy()
}

/**
 * Once the database could not be opened nothing can ever write an update, so
 * the provider must neither keep the ones it buffered nor collect more: the
 * buffer used to grow with every edit until destroy(). The failure is still
 * reported, and flush() still rejects instead of claiming a write.
 *
 * @param {t.TestCase} tc
 */
export const testFailedOpenStopsBufferingUpdates = async tc => {
  const factory = /** @type {any} */ (indexedDB)
  const hadOwnOpen = Object.prototype.hasOwnProperty.call(factory, 'open')
  const realOpen = factory.open
  /** @type {any} */
  const request = {}
  factory.open = () => request
  const doc = new Y.Doc()
  /** @type {IndexeddbPersistence} */
  let persistence
  try {
    persistence = new IndexeddbPersistence(tc.testName, doc)
  } finally {
    if (hadOwnOpen) {
      factory.open = realOpen
    } else {
      delete factory.open
    }
  }
  const text = doc.getText('t')
  text.insert(0, 'a')
  t.compare(persistence._pendingUpdates.length, 1, 'updates are buffered while the database opens')
  const failed = new Promise(resolve => persistence.on('error', resolve))
  request.error = new DOMException('no backing store', 'UnknownError')
  request.onerror({ target: request })
  t.assert(await failed === request.error, 'the failure is reported with its own DOMException')
  t.compare(persistence._pendingUpdates.length, 0, 'the updates nothing can write are dropped')
  for (let i = 0; i < 10; i++) text.insert(0, 'b')
  t.compare(persistence._pendingUpdates.length, 0, 'later updates are not collected')
  t.compare(text.length, 11, 'the document keeps its content')
  let rejected = false
  await persistence.flush().catch(() => { rejected = true })
  t.assert(rejected, 'flush() must not claim that the edits were saved')
  await persistence.destroy()
}

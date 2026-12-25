/* eslint-env browser */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * A failed open leaves nothing to flush to, so the provider must not keep
 * buffering updates for the doc's lifetime: the 'update' listener is detached
 * and the buffer emptied before 'error' is emitted.
 *
 * The open request is stubbed so the failure is fired at a known point.
 *
 * @param {t.TestCase} tc
 */
export const testOpenFailureStopsBufferingUpdates = async tc => {
  const name = tc.testName
  await clearDocument(name)
  const seedDoc = new Y.Doc()
  const seed = new IndexeddbPersistence(name, seedDoc)
  await seed.whenSynced
  seedDoc.getMap('m').set('stored', 1)
  await seed.flush()
  await seed.destroy()

  const factory = /** @type {any} */ (indexedDB)
  const hadOwnOpen = Object.prototype.hasOwnProperty.call(factory, 'open')
  const realOpen = factory.open
  /** @type {any} */
  let failingRequest = null
  factory.open = function (/** @type {string} */ dbName, /** @type {any[]} */ ...rest) {
    if (dbName === name) {
      failingRequest = {}
      return failingRequest
    }
    return realOpen.call(this, dbName, ...rest)
  }
  try {
    const doc = new Y.Doc()
    const persistence = new IndexeddbPersistence(name, doc)
    let bufferedAtError = -1
    const errored = new Promise(resolve => {
      persistence.on('error', () => {
        bufferedAtError = persistence._pendingUpdates.length
        resolve(undefined)
      })
    })
    doc.getMap('m').set('before', 1)
    failingRequest.error = new DOMException('open failed', 'UnknownError')
    failingRequest.onerror({ target: failingRequest })
    await errored

    for (let i = 0; i < 20; i++) {
      doc.getMap('m').set('after' + i, i)
    }
    t.assert(bufferedAtError === 0, `the buffer must be empty when 'error' is emitted, got ${bufferedAtError}`)
    t.assert(
      persistence._pendingUpdates.length === 0,
      `updates must not be buffered after a failed open, got ${persistence._pendingUpdates.length}`
    )
    const listeners = /** @type {any} */ (doc)._observers.get('update')
    t.assert(!(listeners && listeners.has(persistence._storeUpdate)), 'the update listener must be detached')
    t.assert(doc.getMap('m').size === 21, 'the in-memory doc keeps every edit')

    // flush() may reject with the open error; it only has to settle.
    await persistence.flush().catch(() => {})
    await persistence.destroy()
  } finally {
    if (hadOwnOpen) {
      factory.open = realOpen
    } else {
      delete factory.open
    }
  }

  // The data stored before the failure is untouched.
  const reloadDoc = new Y.Doc()
  const reload = new IndexeddbPersistence(name, reloadDoc)
  await reload.whenSynced
  t.compare(reloadDoc.getMap('m').toJSON(), { stored: 1 })
  await reload.destroy()
  await clearDocument(name)
}

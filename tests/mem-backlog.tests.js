/* eslint-env browser */

/**
 * Regression tests: the updates buffered while writes keep failing (quota
 * exceeded, a broken transactionRunner, ...) must not grow by one entry per
 * edit for as long as the failure lasts. The doc's state covers all of them.
 */

import * as Y from 'yjs'
import * as idb from 'lib0/indexeddb'
import { IndexeddbPersistence, clearDocument, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * A provider whose writes fail while `control.fail` is set.
 *
 * @param {string} name
 * @param {Y.Doc} doc
 */
const createFailingProvider = async (name, doc) => {
  await clearDocument(name)
  const control = { fail: false }
  const provider = new IndexeddbPersistence(name, doc, {
    transactionRunner: async work => {
      if (control.fail) throw new Error('writes fail')
      return work()
    }
  })
  await provider.whenSynced
  await provider.flush()
  /**
   * Resolves with a copy of the queue as the next failed flush leaves it.
   *
   * @return {Promise<Array<Uint8Array>>}
   */
  const nextFailure = () => new Promise(resolve => {
    provider.once('error', () => resolve(provider._pendingUpdates.slice()))
  })
  return { provider, control, nextFailure }
}

/**
 * @param {string} name
 * @return {Promise<number>}
 */
const countRows = async name => {
  const db = await idb.openDB(name, () => {})
  try {
    const [store] = idb.transact(db, ['updates'], 'readonly')
    return await idb.count(store)
  } finally {
    db.close()
  }
}

/**
 * @param {string} name
 * @return {Promise<Y.Doc>}
 */
const reload = async name => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, /** @type {Uint8Array} */ (await readSnapshot(name)))
  return doc
}

/**
 * @param {t.TestCase} tc
 */
export const testBacklogOfFailingWritesCollapses = async tc => {
  const doc = new Y.Doc()
  const { provider, control, nextFailure } = await createFailingProvider(tc.testName, doc)
  try {
    const text = doc.getText('t')
    const map = doc.getMap('m')
    /** @param {number} round */
    const edit = round => {
      for (let i = 0; i < 1000; i++) text.insert(text.length, 'a')
      // Overwritten values: the doc drops them, the queue must not hold them.
      for (let i = 0; i < 100; i++) map.set('k', `${'x'.repeat(5000)}${round}-${i}`)
    }
    control.fail = true
    // An update parked for a missing dependency is only in the queue and in
    // the doc's pending structs: it must survive the collapse.
    const remote = new Y.Doc()
    /** @type {Array<Uint8Array>} */
    const remoteUpdates = []
    remote.on('update', update => remoteUpdates.push(update))
    remote.getArray('r').push(['first'])
    remote.getArray('r').push(['second'])
    Y.applyUpdate(doc, remoteUpdates[1])

    for (let round = 0; round < 2; round++) {
      const failed = nextFailure()
      edit(round)
      const queue = await failed
      const bytes = queue.reduce((sum, update) => sum + update.byteLength, 0)
      t.assert(queue.length === 1, `round ${round}: the backlog must collapse (got ${queue.length} updates)`)
      t.assert(bytes < 20_000, `round ${round}: overwritten content must not be held (got ${bytes} bytes)`)
    }

    const sizeBefore = provider._dbsize
    control.fail = false
    await provider.flush()
    t.compare(provider._dbsize, sizeBefore + 1)
    const reloaded = await reload(tc.testName)
    t.compare(reloaded.getText('t').toString(), text.toString())
    t.compare(reloaded.getMap('m').get('k'), map.get('k'))
    Y.applyUpdate(reloaded, remoteUpdates[0])
    t.compareArrays(reloaded.getArray('r').toArray(), ['first', 'second'])
  } finally {
    control.fail = false
    await provider.destroy()
  }
  t.assert(await countRows(tc.testName) <= 2, 'the retry must not store one row per edit')
}

/**
 * A short failure keeps the updates as they are, and a backlog smaller than
 * the doc is never replaced by the larger state: if quota is what makes the
 * writes fail, that would only make them harder to complete.
 *
 * @param {t.TestCase} tc
 */
export const testSmallBacklogIsKept = async tc => {
  const doc = new Y.Doc()
  const { provider, control, nextFailure } = await createFailingProvider(tc.testName, doc)
  try {
    const map = doc.getMap('m')
    map.set('big', 'x'.repeat(1_000_000))
    await provider.flush()
    control.fail = true
    /** @type {Array<Uint8Array>} */
    const updates = []
    doc.on('update', update => updates.push(update))
    for (const edits of [3, 2000, 1]) {
      const failed = nextFailure()
      for (let i = 0; i < edits; i++) map.set('k', i)
      const queue = await failed
      t.assert(queue.length === updates.length && queue.every((update, i) => update === updates[i]), `the backlog must be kept in order (${queue.length} of ${updates.length})`)
    }
    control.fail = false
    await provider.flush()
    const reloaded = await reload(tc.testName)
    t.compare(reloaded.getMap('m').toJSON(), map.toJSON())
  } finally {
    control.fail = false
    await provider.destroy()
  }
}

/**
 * When hydration fails, the initial state is encoded from the doc as it is
 * then, so it already holds the edits buffered meanwhile: they must not stay
 * queued (and be stored) next to it.
 *
 * @param {t.TestCase} tc
 */
export const testRequeuedInitialStateReplacesTheUpdatesItCovers = async tc => {
  await clearDocument(tc.testName)
  const doc = new Y.Doc()
  const arr = doc.getArray('a')
  arr.push(['initial'])
  let fail = true
  const provider = new IndexeddbPersistence(tc.testName, doc, {
    transactionRunner: async work => {
      if (fail) throw new Error('hydration fails')
      return work()
    }
  })
  try {
    /** @type {Promise<Array<Uint8Array>>} */
    const hydrationFailed = new Promise(resolve => {
      provider.once('error', () => resolve(provider._pendingUpdates.slice()))
    })
    for (let i = 0; i < 20; i++) arr.push([`edit ${i}`])
    const queue = await hydrationFailed
    fail = false
    t.assert(queue.length === 1, `only the initial state must be queued (got ${queue.length} updates)`)
    // An edit made after the state was encoded is still written after it.
    arr.push(['later'])
    await provider.flush()
    const reloaded = await reload(tc.testName)
    t.compareArrays(reloaded.getArray('a').toArray(), arr.toArray())
  } finally {
    fail = false
    await provider.destroy()
  }
}

/* eslint-env browser */

/**
 * On a brand-new database hydration leaves `_dbref` at 0 while autoIncrement
 * keys start at 1. The cursor must still move past the rows this provider
 * writes itself (no generated key is < 1, so a first key of 1 proves there is
 * no unseen row), or the first trim re-reads and re-applies all of them. It
 * must stay put when another provider wrote first.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState, readSnapshot } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'

/**
 * @param {string} name
 */
const open = async name => {
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc)
  await provider.whenSynced
  return { doc, provider }
}

/**
 * @param {string} name
 */
const reload = async name => {
  const snapshot = await readSnapshot(name)
  const doc = new Y.Doc()
  if (snapshot !== null) Y.applyUpdate(doc, snapshot)
  return { m: doc.getMap('m').toJSON(), log: doc.getArray('log').toArray() }
}

/**
 * @param {t.TestCase} tc
 */
export const testFreshStoreCursorPassesOwnRows = async tc => {
  await clearDocument(tc.testName)
  const { doc, provider } = await open(tc.testName)
  try {
    const n = 5
    for (let i = 0; i < n; i++) {
      doc.getArray('log').push([i])
      await provider.flush()
    }
    t.compare(await reload(tc.testName), { m: {}, log: [0, 1, 2, 3, 4] }, 'every flushed update is persisted')
    t.assert(provider._dbref === n + 1, `_dbref must be past the ${n} own rows (got ${provider._dbref})`)
  } finally {
    await provider.destroy()
  }
}

/**
 * Another provider (tab) writes the first row of the new database after this
 * one hydrated: the cursor must not skip that unseen row.
 *
 * @param {t.TestCase} tc
 */
export const testFreshStoreCursorKeepsUnseenForeignRow = async tc => {
  await clearDocument(tc.testName)
  const a = await open(tc.testName)
  const b = await open(tc.testName)
  try {
    b.doc.getMap('m').set('fromB', 'x')
    await b.provider.flush()
    a.doc.getArray('log').push([1])
    await a.provider.flush()
    t.assert(a.provider._dbref === 0, `_dbref must not pass the other tab's unseen row (got ${a.provider._dbref})`)

    await storeState(a.provider, true)
    t.compare(a.doc.getMap('m').toJSON(), { fromB: 'x' }, "the trim applied the other tab's row")
    t.compare(await reload(tc.testName), { m: { fromB: 'x' }, log: [1] }, 'consolidation kept both tabs\' edits')
  } finally {
    await a.provider.destroy()
    await b.provider.destroy()
  }
}

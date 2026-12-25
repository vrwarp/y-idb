/* eslint-env browser */

/**
 * Attaching a provider to a doc that already holds content the database has
 * too (e.g. a server-loaded doc) must not append the whole doc state again.
 * Only what the database is missing may be written.
 */

import * as Y from 'yjs'
import * as t from 'lib0/testing.js'
import * as idb from 'lib0/indexeddb.js'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'

const BASE_TEXT = 'abcdefghij'.repeat(2000)

/**
 * @param {string} name
 * @return {Promise<{ rows: number, bytes: number }>}
 */
const dbStats = async name => {
  const db = await idb.openDB(name, () => {})
  const [store] = idb.transact(db, ['updates'], 'readonly')
  const values = /** @type {Array<Uint8Array>} */ (await idb.getAll(store))
  db.close()
  return { rows: values.length, bytes: values.reduce((sum, v) => sum + v.byteLength, 0) }
}

/**
 * Persist BASE_TEXT and return the doc state a server would hand out.
 *
 * @param {string} name
 * @return {Promise<Uint8Array>}
 */
const seed = async name => {
  await clearDocument(name)
  const doc = new Y.Doc()
  const persistence = new IndexeddbPersistence(name, doc)
  await persistence.whenSynced
  doc.getText('t').insert(0, BASE_TEXT)
  await persistence.flush()
  await persistence.destroy()
  const state = Y.encodeStateAsUpdate(doc)
  doc.destroy()
  return state
}

/**
 * Preload a fresh doc with `state`, apply `edit` and then attach a provider.
 *
 * @param {string} name
 * @param {Uint8Array} state
 * @param {function(Y.Text):void} [edit]
 * @return {Promise<string>} the doc's text
 */
const attach = async (name, state, edit) => {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, state)
  if (edit) edit(doc.getText('t'))
  const persistence = new IndexeddbPersistence(name, doc)
  await persistence.whenSynced
  const text = doc.getText('t').toString()
  await persistence.destroy()
  doc.destroy()
  return text
}

/**
 * @param {string} name
 * @return {Promise<string>}
 */
const reload = name => attach(name, Y.encodeStateAsUpdate(new Y.Doc()))

/**
 * @param {t.TestCase} tc
 */
export const testReattachSameContentDoesNotRewriteState = async tc => {
  const name = tc.testName
  const state = await seed(name)
  const before = await dbStats(name)
  for (let i = 0; i < 3; i++) {
    await attach(name, state)
  }
  const after = await dbStats(name)
  t.assert(await reload(name) === BASE_TEXT, 'content reloads intact')
  t.compare(after, before, 'nothing is written when the database already has the content')
  await clearDocument(name)
}

/**
 * @param {t.TestCase} tc
 */
export const testReattachWithExtraInsertsWritesOnlyTheDiff = async tc => {
  const name = tc.testName
  const state = await seed(name)
  const before = await dbStats(name)
  const expected = await attach(name, state, text => text.insert(100, 'EXTRA'))
  const after = await dbStats(name)
  t.assert(await reload(name) === expected, 'the extra insert survives a reload')
  t.assert(after.bytes - before.bytes < state.byteLength / 4, `grew by ${after.bytes - before.bytes} bytes, full state is ${state.byteLength}`)
  await clearDocument(name)
}

/**
 * @param {t.TestCase} tc
 */
export const testReattachWithExtraDeletesOnlyPersistsTheDelete = async tc => {
  const name = tc.testName
  const state = await seed(name)
  const before = await dbStats(name)
  const expected = await attach(name, state, text => text.delete(100, 500))
  const after = await dbStats(name)
  t.assert(expected.length === BASE_TEXT.length - 500)
  t.assert(await reload(name) === expected, 'the delete survives a reload')
  t.assert(after.bytes - before.bytes < state.byteLength / 4, `grew by ${after.bytes - before.bytes} bytes, full state is ${state.byteLength}`)
  await clearDocument(name)
}

/* eslint-env browser */

/**
 * Memory regressions of the trim (`_storeState`): row values it has read, and
 * the full state it has written, must not stay reachable once they are used.
 *
 * Reachability is checked directly, with WeakRefs and a forced gc at a fixed
 * point of the trim transaction; heap sizes and timings are never measured.
 */

import * as Y from 'yjs'
import { IndexeddbPersistence, clearDocument, storeState } from '../src/y-idb.js'
import * as t from 'lib0/testing.js'
import { isNode } from 'lib0/environment.js'

/**
 * @return {Promise<function():void>} forces a full garbage collection
 */
const loadGc = async () => {
  // `import()` (not a static import) keeps the browser test bundle free of
  // node builtins; the ts-ignore covers tsconfig's pre-ES2020 module kind.
  // @ts-ignore
  const v8 = /** @type {typeof import('v8')} */ (await import('v8'))
  // @ts-ignore
  const vm = /** @type {typeof import('vm')} */ (await import('vm'))
  v8.setFlagsFromString('--expose_gc')
  return vm.runInNewContext('gc')
}

/**
 * @typedef {{ deref: function(): any }} Ref
 */

/**
 * `WeakRef` is not in the ES version the type check targets.
 *
 * @param {any} value
 * @return {Ref}
 */
const weakRef = value => new (/** @type {any} */ (globalThis)).WeakRef(value)

/**
 * @param {Array<Ref>} refs
 */
const countAlive = refs => refs.filter(ref => ref.deref() !== undefined).length

/**
 * @typedef {object} TrimProbe
 * @property {Array<Array<Ref>>} reads the rows of each getAll
 * on the updates store, in order
 * @property {Array<Ref>} adds the rows added to it
 */

/**
 * Runs `fn` while tracking the row values it reads and adds, with hooks at
 * the points where they should be unreachable.
 *
 * A new WeakRef keeps its target alive until the current job ends, which
 * would hide what the library itself holds. So a getAll result is registered
 * in one request callback and handed to the library in a later one, through a
 * stand-in request (which also keeps fake-indexeddb's list of finished
 * requests from holding the result).
 *
 * @param {function(TrimProbe):Promise<any>} fn
 * @param {{ onAdd?: function(TrimProbe):void, onPut?: function(TrimProbe):void }} hooks
 * `onAdd` runs before a row is added to the updates store, `onPut` when the
 * trim bookkeeping is stored.
 */
const probeTrim = async (fn, { onAdd = () => {}, onPut = () => {} }) => {
  /** @type {TrimProbe} */
  const probe = { reads: [], adds: [] }
  const { getAll, add, put } = IDBObjectStore.prototype
  /**
   * @this {IDBObjectStore}
   * @param {IDBValidKey|IDBKeyRange|null} [query]
   * @param {number} [count]
   */
  const patchedGetAll = function (query, count) {
    const request = getAll.call(this, query, count)
    if (this.name !== 'updates') return request
    /** @type {Array<Uint8Array>} */
    let rows = []
    /** @type {any} */
    const standIn = {
      onsuccess: null,
      onerror: null,
      // hands the rows over once, without keeping them
      get result () {
        const result = rows
        rows = []
        return result
      }
    }
    request.onsuccess = () => {
      // take the rows out of fake-indexeddb's own request
      rows = request.result.splice(0)
      probe.reads.push(rows.map(row => weakRef(row)))
      this.count().onsuccess = () => standIn.onsuccess()
    }
    return standIn
  }
  /**
   * @this {IDBObjectStore}
   * @param {any} value
   * @param {IDBValidKey} [key]
   */
  const patchedAdd = function (value, key) {
    if (this.name === 'updates') {
      onAdd(probe)
      probe.adds.push(weakRef(value))
    }
    return key === undefined ? add.call(this, value) : add.call(this, value, key)
  }
  /**
   * @this {IDBObjectStore}
   * @param {any} value
   * @param {IDBValidKey} [key]
   */
  const patchedPut = function (value, key) {
    if (this.name === 'custom') onPut(probe)
    return put.call(this, value, key)
  }
  IDBObjectStore.prototype.getAll = /** @type {any} */ (patchedGetAll)
  IDBObjectStore.prototype.add = patchedAdd
  IDBObjectStore.prototype.put = patchedPut
  try {
    await fn(probe)
  } finally {
    IDBObjectStore.prototype.getAll = getAll
    IDBObjectStore.prototype.add = add
    IDBObjectStore.prototype.put = put
  }
}

const TAIL_ROWS = 600

/**
 * A provider on a small base row, followed by a tail of TAIL_ROWS rows.
 *
 * @param {string} name
 * @param {{ trimFullCompactBytes?: number }} [opts]
 */
const openWithTail = async (name, opts = {}) => {
  await clearDocument(name)
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc, opts)
  provider._storeTimeout = 1e9 // trims are driven explicitly
  await provider.whenSynced
  await storeState(provider, true) // base row and trim bookkeeping
  const map = doc.getMap('m')
  for (let i = 0; i < TAIL_ROWS; i++) {
    map.set('k' + (i % 20), 'value-' + i)
  }
  await provider.flush()
  t.assert(provider._dbsize === 1 + TAIL_ROWS, `layout: base row + tail (got ${provider._dbsize} rows)`)
  return provider
}

/**
 * Closes `provider`, after checking its layout, and compares what is stored.
 *
 * @param {IndexeddbPersistence} provider
 * @param {number} rows
 */
const assertStored = async (provider, rows) => {
  t.assert(provider._dbsize === rows, `the trim left ${rows} row(s) (got ${provider._dbsize})`)
  const expected = provider.doc.getMap('m').toJSON()
  await provider.destroy()
  const doc = new Y.Doc()
  const reader = new IndexeddbPersistence(provider.name, doc)
  await reader.whenSynced
  t.compare(doc.getMap('m').toJSON(), expected)
  await reader.destroy()
}

/**
 * The byte budget turns an incremental trim into a full consolidation after
 * the tail has been read. The tail is useless from then on, but it used to
 * stay reachable while the state of the whole document was encoded.
 *
 * @param {t.TestCase} tc
 */
export const testByteTriggeredFullTrimReleasesTailFirst = async tc => {
  t.skip(!isNode)
  const gc = await loadGc()
  const provider = await openWithTail(tc.testName, { trimFullCompactBytes: 1 })
  let alive = -1
  let read = -1
  await probeTrim(() => storeState(provider, false), {
    onAdd: probe => {
      gc()
      const tail = probe.reads.slice(1).flat()
      read = tail.length
      alive = countAlive(tail)
    }
  })
  t.assert(read > 0, `the trim read tail rows (got ${read})`)
  t.assert(alive === 0, `no tail row is reachable while the full state is stored (got ${alive} of ${read})`)
  await assertStored(provider, 1)
}

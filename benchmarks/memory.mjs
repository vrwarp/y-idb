/* eslint-env browser */
/**
 * y-idb memory benchmark: what the provider keeps alive
 *
 * Four scenarios, each run with the REAL IndexeddbPersistence provider on
 * fake-indexeddb. "Retained" is V8 heapUsed + arrayBuffers after a forced
 * full GC, always reported as a difference that leaves out the Y.Doc and the
 * database (fake-indexeddb keeps its rows in this same process):
 *
 *  a) backlog:   BACKLOG_EDITS one-character edits while every write fails.
 *                Retained = doc with provider - same doc without one. Then
 *                the writes recover: rows the backlog was written as.
 *  b) hydration: load a database of HYDRATION_ROWS rows. Live memory above
 *                the pre-load baseline when the load transaction starts
 *                (raw rows), when all rows are integrated (the peak: raw rows
 *                still referenced + decoded doc) and once synced (the doc).
 *  c) destroyed: the app keeps DESTROYED_PROVIDERS destroyed providers.
 *                Retained = what dropping them releases while their docs stay
 *                alive; once for providers that worked, once for providers
 *                whose database never opened.
 *  d) re-attach: a doc preloaded from elsewhere (e.g. a server) with content
 *                the database already has is attached REATTACHES times.
 *                Database bytes afterwards; no GC involved, deterministic.
 *
 * a, b and d reload or compare the content, so a memory saving that loses
 * updates fails the benchmark.
 *
 * fake-indexeddb never releases finished transactions (see aging.mjs), whose
 * closures reference the providers; browsers do. They are dropped before
 * each measurement.
 *
 * Run with: npm run bench:memory
 * (MEMORY_JSON=1 prints one JSON object instead. Without --expose-gc, the
 * retained figures of a-c include garbage and mean little.)
 */
import 'fake-indexeddb/auto'
import FDBDatabase from 'fake-indexeddb/lib/FDBDatabase'
import * as Y from 'yjs'
import { performance } from 'node:perf_hooks'
import { IndexeddbPersistence, clearDocument } from '../src/y-idb.js'

const BACKLOG_EDITS = 20_000
const HYDRATION_ROWS = 3_000
const HYDRATION_ROW_CHARS = 8_192
const DESTROYED_PROVIDERS = 50
const DESTROYED_EDITS = 200
const REATTACHES = 20
const JSON_OUT = Boolean(process.env.MEMORY_JSON)
const HAS_GC = typeof globalThis.gc === 'function'

const fmtBytes = (n) => Math.abs(n) >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : Math.abs(n) >= 1024 ? (n / 1024).toFixed(1) + ' KB' : Math.round(n) + ' B'

// Remember every fake-indexeddb database, to release its finished
// transactions before measuring (internals; pinned to 6.2.5).
const rawDatabases = new Set()
const fakeTransaction = FDBDatabase.prototype.transaction
FDBDatabase.prototype.transaction = function (...args) {
  const raw = /** @type {any} */ (this)._rawDatabase
  if (raw && Array.isArray(raw.transactions)) rawDatabases.add(raw)
  return fakeTransaction.apply(this, args)
}

const tick = () => new Promise(resolve => setImmediate(resolve))

/** Live bytes right now; callable from inside a Yjs event. */
const liveBytesSync = () => {
  if (HAS_GC) {
    // Twice: ArrayBuffers freed by one collection are only accounted for at
    // the next.
    globalThis.gc()
    globalThis.gc()
  }
  const { heapUsed, arrayBuffers } = process.memoryUsage()
  return heapUsed + arrayBuffers
}

/** Live bytes once pending callbacks ran and finished transactions are gone. */
const liveBytes = async () => {
  for (let i = 0; i < 3; i++) {
    await tick()
    for (const raw of rawDatabases) {
      raw.transactions = raw.transactions.filter(tx => tx._state !== 'finished')
    }
    if (HAS_GC) globalThis.gc()
  }
  return liveBytesSync()
}

const assert = (cond, message) => {
  if (!cond) throw new Error(message)
}

const openRaw = name => new Promise((resolve, reject) => {
  const req = indexedDB.open(name)
  req.onsuccess = () => resolve(req.result)
  req.onerror = () => reject(req.error)
})

const dbRows = async name => {
  const db = await openRaw(name)
  const rows = await new Promise((resolve, reject) => {
    const req = db.transaction(['updates'], 'readonly').objectStore('updates').getAll()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  db.close()
  return { count: rows.length, bytes: rows.reduce((sum, row) => sum + row.byteLength, 0) }
}

const loadText = async name => {
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc)
  await provider.whenSynced
  const text = doc.getText('t').toString()
  await provider.destroy()
  return text
}

/** Appends `edits` characters, one transaction each, yielding regularly. */
const type = async (doc, edits) => {
  const text = doc.getText('t')
  for (let i = 0; i < edits; i++) {
    text.insert(text.length, String.fromCharCode(97 + i % 26))
    if (i % 100 === 99) await tick()
  }
}

const backlog = async () => {
  const name = 'memory-bench-backlog'
  await clearDocument(name)

  const controlBefore = await liveBytes()
  const control = new Y.Doc()
  await type(control, BACKLOG_EDITS)
  const controlBytes = await liveBytes() - controlBefore

  let failing = false
  const doc = new Y.Doc()
  const provider = new IndexeddbPersistence(name, doc, {
    transactionRunner: async work => {
      if (failing) throw new Error('simulated write failure')
      return work()
    }
  })
  provider.on('error', () => {})
  await provider.whenSynced
  failing = true
  const before = await liveBytes()
  await type(doc, BACKLOG_EDITS)
  const retained = await liveBytes() - before - controlBytes
  const bufferedUpdates = provider._pendingUpdates.length
  const bufferedBytes = provider._pendingUpdates.reduce((sum, u) => sum + u.byteLength, 0)

  failing = false
  await provider.flush()
  const expected = doc.getText('t').toString()
  await provider.destroy()
  const rows = await dbRows(name)
  assert(expected === control.getText('t').toString(), 'backlog: docs diverged')
  assert(await loadText(name) === expected, 'backlog: edits lost')
  await clearDocument(name)
  return { edits: BACKLOG_EDITS, retained, bufferedUpdates, bufferedBytes, rowsAfterRecovery: rows.count, dbBytesAfterRecovery: rows.bytes }
}

const hydration = async () => {
  const name = 'memory-bench-hydration'
  await clearDocument(name)
  // Written as raw rows, so that the row count does not depend on how the
  // provider batches or merges its writes.
  await new IndexeddbPersistence(name, new Y.Doc()).destroy()
  let source = new Y.Doc()
  let rows = []
  source.on('update', u => { rows.push(u) })
  for (let i = 0; i < HYDRATION_ROWS; i++) {
    source.getArray('a').push([String(i).padEnd(HYDRATION_ROW_CHARS, 'x')])
  }
  const db = await openRaw(name)
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['updates'], 'readwrite')
    for (const row of rows) tx.objectStore('updates').add(row)
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error)
  })
  db.close()
  const dbBytes = rows.reduce((sum, u) => sum + u.byteLength, 0)
  source.destroy()
  source = rows = /** @type {any} */ (null)

  const doc = new Y.Doc()
  const before = await liveBytes()
  let start = 0
  let peak = 0
  const onStart = () => {
    if (start === 0) start = liveBytesSync() - before
  }
  const onIntegrated = () => { peak = Math.max(peak, liveBytesSync() - before) }
  doc.on('beforeTransaction', onStart)
  doc.on('beforeObserverCalls', onIntegrated)
  doc.on('afterTransaction', onIntegrated)
  const provider = new IndexeddbPersistence(name, doc)
  provider._storeTimeout = 1e9 // no trim: only the load is measured
  await provider.whenSynced
  doc.off('beforeTransaction', onStart)
  doc.off('beforeObserverCalls', onIntegrated)
  doc.off('afterTransaction', onIntegrated)
  const synced = await liveBytes() - before
  assert(doc.getArray('a').length === HYDRATION_ROWS, 'hydration: rows lost')
  await provider.destroy()
  await clearDocument(name)
  return { rows: HYDRATION_ROWS, dbBytes, start, peak: Math.max(start, peak), synced }
}

const destroyed = async (openFails) => {
  const name = i => `memory-bench-destroyed-${i}`
  const docs = []
  let providers = []
  const factory = /** @type {any} */ (indexedDB)
  if (openFails) factory.open = () => { throw new Error('simulated open failure') }
  try {
    for (let i = 0; i < DESTROYED_PROVIDERS; i++) {
      const doc = new Y.Doc()
      const provider = new IndexeddbPersistence(name(i), doc)
      provider.on('error', () => {})
      if (!openFails) await provider.whenSynced
      await type(doc, DESTROYED_EDITS)
      docs.push(doc)
      providers.push(provider)
    }
    await Promise.all(providers.map(p => p.destroy()))
  } finally {
    if (openFails) delete factory.open
  }
  const bufferedBytes = providers.reduce((sum, p) => sum + p._pendingUpdates.reduce((s, u) => s + u.byteLength, 0), 0)
  const kept = await liveBytes()
  providers = []
  const retained = kept - await liveBytes()
  // The docs stay reachable until here, so they are not part of `retained`.
  for (const doc of docs) assert(doc.getText('t').length === DESTROYED_EDITS, 'destroyed: edits lost')
  if (!openFails) {
    for (let i = 0; i < DESTROYED_PROVIDERS; i++) await clearDocument(name(i))
  }
  return { providers: DESTROYED_PROVIDERS, retained, retainedPerProvider: retained / DESTROYED_PROVIDERS, bufferedBytes }
}

const reattach = async () => {
  const name = 'memory-bench-reattach'
  await clearDocument(name)
  const server = new Y.Doc()
  await type(server, 2_000)
  server.getText('t').insert(0, 'y'.repeat(50_000))
  const state = Y.encodeStateAsUpdate(server)
  let first = { count: 0, bytes: 0 }
  // the first attach stores the content, the others find it stored
  for (let i = 0; i <= REATTACHES; i++) {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, state)
    const provider = new IndexeddbPersistence(name, doc)
    await provider.whenSynced
    await provider.destroy()
    if (i === 0) first = await dbRows(name)
  }
  const last = await dbRows(name)
  assert(await loadText(name) === server.getText('t').toString(), 're-attach: content differs')
  await clearDocument(name)
  return { reattaches: REATTACHES, stateBytes: state.byteLength, firstBytes: first.bytes, rows: last.count, dbBytes: last.bytes }
}

const main = async () => {
  const t0 = performance.now()
  const a = await backlog()
  const b = await hydration()
  const c = { worked: await destroyed(false), openFailed: await destroyed(true) }
  const d = await reattach()
  const runMs = performance.now() - t0

  if (JSON_OUT) {
    console.log(JSON.stringify({ gc: HAS_GC, backlog: a, hydration: b, destroyed: c, reattach: d, runMs }))
    return
  }
  console.log('\n=== y-idb memory: what the provider keeps alive ===')
  if (!HAS_GC) console.log('WARNING: no global.gc (run with node --expose-gc): retained figures include garbage')
  console.log(`a) backlog, ${a.edits} edits while writes fail: retained ${fmtBytes(a.retained)} | buffered ${a.bufferedUpdates} updates, ${fmtBytes(a.bufferedBytes)} | after recovery ${a.rowsAfterRecovery} rows, ${fmtBytes(a.dbBytesAfterRecovery)}`)
  console.log(`b) hydration, ${b.rows} rows, ${fmtBytes(b.dbBytes)}: raw rows ${fmtBytes(b.start)} | peak ${fmtBytes(b.peak)} | synced ${fmtBytes(b.synced)} | peak/synced ${(b.peak / b.synced).toFixed(2)}`)
  for (const [label, r] of /** @type {Array<[string, typeof c.worked]>} */ ([['worked', c.worked], ['open failed', c.openFailed]])) {
    console.log(`c) ${r.providers} destroyed providers kept (${label}): retained ${fmtBytes(r.retained)}, ${fmtBytes(r.retainedPerProvider)} each | still buffered ${fmtBytes(r.bufferedBytes)}`)
  }
  console.log(`d) ${d.reattaches} re-attaches of a preloaded ${fmtBytes(d.stateBytes)} doc: database ${fmtBytes(d.firstBytes)} -> ${fmtBytes(d.dbBytes)} in ${d.rows} rows (${(d.dbBytes / d.stateBytes).toFixed(1)}x the doc)`)
  console.log(`run ${(runMs / 1000).toFixed(1)} s`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

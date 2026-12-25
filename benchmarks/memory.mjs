/* eslint-env browser */
/**
 * y-idb memory benchmark: what the provider holds, at its peak and afterwards
 *
 * Drives one seeded document through the provider's memory-sensitive paths
 * and reports, per phase, how many bytes of update data are alive:
 *
 *  - hydrate:    `new IndexeddbPersistence(...)` -> whenSynced on a database
 *                holding one base row plus many small rows
 *  - flush:      small edits, flushed in batches
 *  - trim-delta: a storeState(provider, false) that folds a tail of rows
 *  - trim-full:  a storeState(provider) that re-encodes the document
 *  - backlog:    a long episode in which the transactionRunner rejects every
 *                write, then the flush that recovers from it
 *  - reattach:   a filled doc attached to a database that already holds its
 *                state, several times over (rows it adds are loaded, and
 *                merged, by every later hydration)
 *  - snapshot:   readSnapshot() on a database of many rows
 *  - destroy:    provider churn; what survives destroy() while the doc lives
 *
 * Columns:
 *  - peak:       highest live ArrayBuffer bytes seen during the phase, over
 *                the level at its start
 *  - retained:   the same once the phase is over and idle
 *  - heap:       JS heap growth over the phase, idle to idle. It includes the
 *                document the phase built and the harness's own bookkeeping,
 *                so compare it between two libraries, don't read it alone
 *  - read / maxRead: bytes getAll() returned, in total and by the largest
 *                single request (each result is in memory all at once)
 *  - added / rows: bytes and rows passed to add()
 *
 * Why the figures can be trusted:
 *  - every sample is taken right after a forced full GC, so garbage does not
 *    count and GC timing does not show. Samples are taken where the library
 *    holds the most: when a getAll() result arrives, at every document
 *    update applied from it, when a large row is handed to add(), and when a
 *    transaction ends. A copy that is made and dropped between two samples
 *    is not seen, so a peak is a lower bound.
 *  - fake-indexeddb keeps its rows on the same heap. The harness tracks the
 *    buffers of stored rows and subtracts those still alive, including the
 *    deleted ones its rollback log holds. Finished transactions, which
 *    browsers release and fake-indexeddb does not, are dropped (as in
 *    ./aging.mjs; this relies on the pinned 6.2.5).
 *  - the workload is seeded and `setTimeout` is a virtual clock (as in
 *    ./flush-failure.mjs), so row and byte counts are exact from run to run.
 *    Live bytes repeat to within about a KB.
 *  - after the last phase a fresh doc is loaded and compared with the live
 *    one: a library that saves memory by losing data fails the run.
 *
 * The library is loaded from MEMORY_LIB, so the same file measures two
 * versions. Only exported functions are used, plus `_storeTimeout` (to keep
 * automatic trims out of the other phases) and `db` (for a WeakRef).
 *
 * Run with: npm run bench:memory
 *   MEMORY_LIB=/path/to/other/checkout/src/y-idb.js   library to measure
 *                      (default ../src/y-idb.js; relative to this file)
 *   MEMORY_SCALE=1     multiplies the number of edits
 *   MEMORY_JSON=1      print one JSON object instead
 */
import 'fake-indexeddb/auto'
import FDBDatabase from 'fake-indexeddb/lib/FDBDatabase'
import * as Y from 'yjs'

const LIB = process.env.MEMORY_LIB || '../src/y-idb.js'
const SCALE = Number(process.env.MEMORY_SCALE || 1)
const JSON_OUT = Boolean(process.env.MEMORY_JSON)
const SEED = 20260820
const DB = 'y-idb-memory-bench'
// Rows at least this large are worth a (few ms) GC when they reach add().
const LARGE_ROW_BYTES = 4096

const scaled = (n) => Math.max(1, Math.round(n * SCALE))
const fmtBytes = (n) => Math.abs(n) >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB'

// One GC thread: buffers are freed before gc() returns, and a busy machine
// does not stall it. Node has to be launched with these flags: turning
// --single-threaded-gc on from here crashes Node 20 if V8 has already started
// a concurrent mark.
const GC_FLAGS = ['--expose-gc', '--single-threaded-gc']
if (!GC_FLAGS.every(flag => process.execArgv.includes(flag))) {
  console.error(`Run this with: npm run bench:memory (node ${GC_FLAGS.join(' ')} benchmarks/memory.mjs)`)
  process.exit(1)
}
const gc = globalThis.gc

// --- Virtual clock (see ./flush-failure.mjs) --------------------------------
const realSetImmediate = globalThis.setImmediate
const clock = { now: 0, seq: 0, timers: new Map() }
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  const id = ++clock.seq
  clock.timers.set(id, { at: clock.now + Math.max(0, Number(ms) || 0), fn, args })
  return id
}
globalThis.clearTimeout = (id) => { clock.timers.delete(id) }

// --- Window listeners -------------------------------------------------------
// Node has no global event target. Counting registrations shows listeners
// that outlive their provider; installed before the library is loaded.
/** @type {Map<string, Set<any>>} */
const listeners = new Map()
globalThis.addEventListener = (type, fn) => {
  if (!listeners.has(type)) listeners.set(type, new Set())
  listeners.get(type).add(fn)
}
globalThis.removeEventListener = (type, fn) => { listeners.get(type)?.delete(fn) }
const listenerCount = () => [...listeners.values()].reduce((n, fns) => n + fns.size, 0)

// --- Live-byte accounting ---------------------------------------------------
/** Buffers fake-indexeddb stores rows in. @type {Set<WeakRef<ArrayBuffer>>} */
const storedBuffers = new Set()
const storedBytes = () => {
  let bytes = 0
  for (const ref of storedBuffers) {
    const buffer = ref.deref()
    if (buffer === undefined) storedBuffers.delete(ref)
    else bytes += buffer.byteLength
  }
  return bytes
}
/** Live ArrayBuffer bytes that are not fake-indexeddb's stored rows. */
const liveBytes = () => {
  gc()
  return process.memoryUsage().arrayBuffers - storedBytes()
}

let sampling = false
let peak = -Infinity
let movedSinceSample = 0
const sample = () => {
  movedSinceSample = 0
  if (sampling) peak = Math.max(peak, liveBytes())
}
/** Sample unless hardly any row data moved since the last one (a GC costs ms). */
const sampleIfMoved = () => { if (movedSinceSample >= LARGE_ROW_BYTES) sample() }
const counters = { read: 0, maxRead: 0, added: 0, rows: 0 }

// --- IndexedDB instrumentation ----------------------------------------------
let openTx = 0
const pruneFinished = (raw) => {
  if (raw && Array.isArray(raw.transactions)) {
    raw.transactions = raw.transactions.filter(tx => tx._state !== 'finished')
  }
}
/** @type {any} */
let rawDatabase = null
const origTransaction = FDBDatabase.prototype.transaction
FDBDatabase.prototype.transaction = function (...args) {
  rawDatabase = /** @type {any} */ (this)._rawDatabase
  pruneFinished(rawDatabase)
  const tx = origTransaction.apply(this, args)
  openTx++
  const done = () => { openTx--; sampleIfMoved() }
  tx.addEventListener('complete', done)
  tx.addEventListener('abort', done)
  return tx
}
const origAdd = IDBObjectStore.prototype.add
IDBObjectStore.prototype.add = function (value, key) {
  const bytes = (value && value.byteLength) || 0
  counters.rows++
  counters.added += bytes
  movedSinceSample += bytes
  if (bytes >= LARGE_ROW_BYTES) sample()
  const request = origAdd.call(this, value, key)
  const raw = /** @type {any} */ (this)._rawObjectStore
  request.addEventListener('success', () => {
    const record = raw.records.get(request.result)
    if (record && record.value.buffer) storedBuffers.add(new WeakRef(record.value.buffer))
  })
  return request
}
const origGetAll = IDBObjectStore.prototype.getAll
IDBObjectStore.prototype.getAll = function (...args) {
  const request = origGetAll.apply(this, args)
  request.addEventListener('success', () => {
    const bytes = request.result.reduce((n, row) => n + (row.byteLength || 0), 0)
    counters.read += bytes
    counters.maxRead = Math.max(counters.maxRead, bytes)
    movedSinceSample += bytes
    sampleIfMoved()
  })
  return request
}

// --- Driver -----------------------------------------------------------------
const tick = () => new Promise(resolve => realSetImmediate(resolve))
/** Let real (setImmediate-scheduled) IndexedDB work finish. */
const settle = async () => {
  let idle = 0
  while (idle < 3) {
    await tick()
    idle = openTx === 0 ? idle + 1 : 0
  }
}
/** Fires the earliest virtual timer due by `until`; false if there is none. */
const fireNextTimer = (until) => {
  let nextId = null
  let next = null
  for (const [id, timer] of clock.timers) {
    if (timer.at <= until && (next === null || timer.at < next.at)) {
      nextId = id
      next = timer
    }
  }
  if (next === null) return false
  clock.timers.delete(nextId)
  clock.now = Math.max(clock.now, next.at)
  next.fn(...next.args)
  return true
}
/** Advance simulated time by `ms`, firing due timers in order. */
const advanceBy = async (ms) => {
  const until = clock.now + ms
  do { await settle() } while (fireNextTimer(until))
  clock.now = until
}
/** Run simulated time forward until `p` settles; resolves to its value. */
const driveUntil = async (p) => {
  const state = { done: false }
  p.then(() => { state.done = true }, () => { state.done = true })
  while (!state.done) {
    await settle()
    if (!state.done && !fireNextTimer(Infinity)) await tick()
  }
  return p
}
/** No transaction left, finished ones released, WeakRefs cleared. */
const idle = async () => {
  await settle()
  pruneFinished(rawDatabase)
  for (let i = 0; i < 3; i++) {
    gc()
    await tick()
  }
}

// --- Workload ---------------------------------------------------------------
let rngState = SEED
const random = () => { // mulberry32
  rngState = (rngState + 0x6D2B79F5) | 0
  let r = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState)
  r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
  return ((r ^ (r >>> 14)) >>> 0) / 4294967296
}
let editNr = 0
/** One small edit: mostly text at a random place, some map overwrites. */
const edit = (doc) => {
  editNr++
  if (editNr % 4 === 0) {
    doc.getMap('progress').set('book-' + Math.floor(random() * 20), { at: editNr, pct: random() })
  } else {
    const text = doc.getText('text')
    text.insert(Math.floor(random() * text.length), `edit ${editNr} ${random().toString(36).slice(2)} `)
  }
}
let docNr = 0
const newDoc = () => {
  const doc = new Y.Doc()
  doc.clientID = SEED + ++docNr // random by default: varint sizes would vary
  return doc
}

const main = async () => {
  const {
    IndexeddbPersistence, storeState, readSnapshot, writeSnapshot
  } = await import(new URL(LIB, import.meta.url).href)

  let failing = false
  const errors = { count: 0 }
  const transactionRunner = async (work) => {
    if (failing) throw new Error('transactionRunner down')
    return work()
  }
  const attach = (doc) => {
    const provider = new IndexeddbPersistence(DB, doc, { transactionRunner })
    provider._storeTimeout = 1e9 // trims are run explicitly below
    provider.on('error', () => { errors.count++ })
    return provider
  }

  const phases = []
  const phase = async (name, work) => {
    await idle()
    Object.assign(counters, { read: 0, maxRead: 0, added: 0, rows: 0 })
    const start = liveBytes()
    const heapStart = process.memoryUsage().heapUsed
    peak = start
    sampling = true
    const extra = await work()
    sample()
    sampling = false
    await idle()
    const end = liveBytes()
    phases.push({
      name,
      peakBytes: peak - start,
      retainedBytes: end - start,
      heapBytes: process.memoryUsage().heapUsed - heapStart,
      ...counters,
      extra: extra || {}
    })
  }

  // The base row: a document of some size, written as a snapshot.
  {
    const seedDoc = newDoc()
    seedDoc.transact(() => { for (let i = scaled(8000); i > 0; i--) edit(seedDoc) })
    await driveUntil(writeSnapshot(DB, Y.encodeStateAsUpdate(seedDoc)))
    // One committed full trim (bookkeeping), then a tail of small rows.
    const doc = newDoc()
    const provider = attach(doc)
    await driveUntil(provider.whenSynced)
    await driveUntil(storeState(provider))
    for (let i = scaled(2000); i > 0; i--) edit(doc)
    await driveUntil(provider.flush())
    await driveUntil(provider.destroy())
  }

  const doc = newDoc()
  /** @type {any} */
  let provider
  await phase('hydrate', async () => {
    let applied = 0
    // Rows applied one by one fire one event each: sample a few of them.
    const onUpdate = () => { if (applied++ % 200 === 0) sample() }
    doc.on('update', onUpdate)
    provider = attach(doc)
    await driveUntil(provider.whenSynced)
    doc.off('update', onUpdate)
  })
  const encodedBytes = Y.encodeStateAsUpdate(doc).byteLength

  await phase('flush', async () => {
    let updateBytes = 0
    const onUpdate = (u) => { updateBytes += u.byteLength }
    doc.on('update', onUpdate)
    for (let i = scaled(2000); i > 0; i--) {
      edit(doc)
      if (i % 50 === 1) await driveUntil(provider.flush())
    }
    doc.off('update', onUpdate)
    return { updateBytes }
  })
  await phase('trim-delta', () => driveUntil(storeState(provider, false)))
  await phase('trim-full', () => driveUntil(storeState(provider)))

  await phase('backlog', async () => {
    let updateBytes = 0
    const onUpdate = (u) => { updateBytes += u.byteLength }
    doc.on('update', onUpdate)
    const before = liveBytes()
    errors.count = 0
    failing = true
    const edits = scaled(3000)
    for (let i = 0; i < edits; i++) {
      edit(doc)
      await advanceBy(500)
      if (i % 250 === 0) sample()
    }
    doc.off('update', onUpdate)
    await idle()
    const backlogBytes = liveBytes() - before
    const failedAttempts = errors.count
    failing = false
    await driveUntil(provider.flush())
    return { updateBytes, backlogBytes, failedAttempts }
  })

  await driveUntil(provider.destroy())
  await phase('reattach', async () => {
    for (let i = 0; i < 5; i++) {
      provider = attach(doc)
      await driveUntil(provider.whenSynced)
      await driveUntil(provider.flush())
      await driveUntil(provider.destroy())
    }
    return { attaches: 5 }
  })
  provider = null

  await phase('snapshot', async () => {
    const snapshot = await driveUntil(readSnapshot(DB))
    return { snapshotBytes: snapshot.byteLength }
  })

  // The doc outlives its providers here; the harness holds no reference.
  await phase('destroy', async () => {
    const live = newDoc()
    const docListeners = () => [...live._observers.values()].reduce((n, fns) => n + fns.size, 0)
    const docBefore = docListeners() // Yjs registers a few of its own
    const before = listenerCount()
    /** @type {Array<WeakRef<any>>} */
    const providers = []
    /** @type {Array<WeakRef<any>>} */
    const connections = []
    const cycle = async () => {
      const p = attach(live)
      await driveUntil(p.whenSynced)
      live.getMap('progress').set('cycle', providers.length)
      await driveUntil(p.flush())
      providers.push(new WeakRef(p))
      connections.push(new WeakRef(p.db))
      await driveUntil(p.destroy())
    }
    for (let i = 0; i < 20; i++) await cycle()
    await idle()
    const alive = (refs) => refs.filter(ref => ref.deref() !== undefined).length
    return {
      cycles: 20,
      providersAlive: alive(providers),
      connectionsAlive: alive(connections),
      windowListenersLeft: listenerCount() - before,
      docListenersLeft: docListeners() - docBefore
    }
  })

  // Nothing above may have lost an edit of the live doc.
  const reloaded = newDoc()
  const check = attach(reloaded)
  await driveUntil(check.whenSynced)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(reloaded)) // the 'destroy' phase's own edits
  const intact = reloaded.getText('text').toString() === doc.getText('text').toString() &&
    Y.encodeStateVector(reloaded).byteLength === Y.encodeStateVector(doc).byteLength &&
    [...doc.getMap('progress').entries()].every(([k, v]) => JSON.stringify(reloaded.getMap('progress').get(k)) === JSON.stringify(v))
  await driveUntil(check.destroy())

  if (JSON_OUT) {
    console.log(JSON.stringify({ encodedBytes, intact, phases }))
  } else {
    console.log(`\n=== y-idb memory: live bytes per phase (${LIB}) ===`)
    console.log(`document: ${fmtBytes(encodedBytes)} encoded; data intact after reload: ${intact}`)
    console.log('phase | peak | retained | heap | read | maxRead | added | rows')
    for (const p of phases) {
      console.log([
        p.name, fmtBytes(p.peakBytes), fmtBytes(p.retainedBytes), fmtBytes(p.heapBytes),
        fmtBytes(p.read), fmtBytes(p.maxRead), fmtBytes(p.added), p.rows
      ].join(' | '))
    }
    for (const p of phases) {
      const extra = Object.entries(p.extra).map(([k, v]) => `${k}=${k.endsWith('Bytes') ? fmtBytes(v) : v}`)
      if (extra.length > 0) console.log(`${p.name}: ${extra.join(' ')}`)
    }
  }
  if (!intact) throw new Error('the reloaded document differs from the live one')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

/* eslint-env browser */

import * as t from 'lib0/testing.js'
import { isNode } from 'lib0/environment.js'

/**
 * Smoke test for `npm run bench:memory` (benchmarks/memory.mjs) on a tiny
 * workload. It pins what makes the figures trustworthy: the row and byte
 * counts are exact, no edit is lost along the way, and the harness itself
 * keeps no provider alive (fake-indexeddb retains finished transactions, and
 * through their handlers every provider, unless the bench releases them).
 * Live bytes are left out: they are for reading, not for asserting on.
 *
 * @param {t.TestCase} _tc
 */
export const testMemoryBenchReportsEveryPhase = async _tc => {
  // spawns the node benchmark
  t.skip(!isNode)
  // `import()` (not a static import) keeps the browser test bundle free of
  // node builtins; the ts-ignore covers tsconfig's pre-ES2020 module kind.
  // @ts-ignore
  const cp = /** @type {typeof import('child_process')} */ (await import('child_process'))
  // @ts-ignore
  const path = /** @type {typeof import('path')} */ (await import('path'))
  // The runner entry point is tests/node.js, so the repo root is one level up.
  const bench = path.join(path.dirname(path.resolve(process.argv[1])), '..', 'benchmarks', 'memory.mjs')
  /** @type {string} */
  const stdout = await new Promise((resolve, reject) => {
    // The same flags as the npm script; the bench refuses to run without them.
    cp.execFile(process.execPath, ['--expose-gc', '--single-threaded-gc', bench], {
      env: { ...process.env, MEMORY_SCALE: '0.02', MEMORY_JSON: '1', MEMORY_LIB: '' }
    }, (err, out, errOut) => {
      if (err) {
        reject(new Error(`${bench} failed: ${err.message}\n${errOut}`))
      } else {
        resolve(String(out))
      }
    })
  })
  const { intact, phases } = JSON.parse(stdout)
  t.assert(intact === true, 'the reloaded document matches the live one')
  t.compare(phases.map((/** @type {any} */ p) => p.name), [
    'hydrate', 'flush', 'trim-delta', 'trim-full', 'backlog', 'reattach', 'snapshot', 'destroy'
  ])
  const byName = Object.fromEntries(phases.map((/** @type {any} */ p) => [p.name, p]))
  t.assert(byName.hydrate.read > 0, 'hydration reads the stored rows')
  // 40 edits, each written as its own update
  t.assert(byName.flush.added >= byName.flush.extra.updateBytes, 'the flush phase wrote its edits')
  t.assert(byName.backlog.extra.failedAttempts > 0, 'writes failed during the backlog phase')
  t.assert(byName.backlog.rows > 0, 'the backlog was written after the recovery')
  t.assert(byName.destroy.extra.docListenersLeft === 0, 'destroyed providers left no listener on the doc')
  t.assert(byName.destroy.extra.providersAlive === 0,
    `destroyed providers are collected (${byName.destroy.extra.providersAlive} still alive)`)
}

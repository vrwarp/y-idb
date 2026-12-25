import * as indexeddb from './y-idb.tests.js'
import * as destroyBeforeOpen from './destroy-before-open.tests.js'
import * as hydrationInitstate from './hydration-initstate.tests.js'
import * as dbrefAbort from './dbref-abort.tests.js'
import * as runnerSettle from './runner-settle.tests.js'
import * as runnerSyncThrow from './runner-sync-throw.tests.js'
import * as snapshotAtomicity from './snapshot-atomicity.tests.js'
import * as openFailure from './open-failure.tests.js'
import * as hydrationError from './hydration-error.tests.js'
import * as unloadWrite from './unload-write.tests.js'
import * as errorPayload from './error-payload.tests.js'
import * as errorListener from './error-listener.tests.js'
import * as pendingStructs from './pending-structs.tests.js'
import * as corruptRow from './corrupt-row.tests.js'
import * as corruptFlagAbort from './corrupt-flag-abort.tests.js'
import * as snapshotErrors from './snapshot-errors.tests.js'
import * as peerDeps from './peer-deps.tests.js'
import * as lifecycleRunner from './lifecycle-runner.tests.js'
import * as destroyTimers from './destroy-timers.tests.js'
import * as flushBackoff from './flush-backoff.tests.js'
import * as hydrationEncode from './hydration-encode.tests.js'
import * as trimOwnRows from './trim-own-rows.tests.js'
import * as trimFailure from './trim-failure.tests.js'
import * as trimCommitAbort from './trim-commit-abort.tests.js'
import * as trimWastedMerge from './trim-wasted-merge.tests.js'
import * as flushRetryExhausted from './flush-retry-exhausted.tests.js'
import * as benchHarness from './bench-harness.tests.js'
import * as staleCursorAbort from './stale-cursor-abort.tests.js'
import * as pagehideRunner from './pagehide-runner.tests.js'
import * as visibilityDestroy from './visibility-destroy.tests.js'
import * as yjsPeerFloor from './yjs-peer-floor.tests.js'
import * as detachedUpdate from './detached-update.tests.js'
import * as debounceRetryBackoff from './debounce-retry-backoff.tests.js'
import * as mem01UnboundedBuffer from './mem-01-unbounded-buffer.tests.js'
import * as mem02OpenFailureLeak from './mem-02-open-failure-leak.tests.js'
import * as mem03SyncedListener from './mem-03-synced-listener.tests.js'
import * as mem04RequeueSuperset from './mem-04-requeue-superset.tests.js'
import * as mem05DestroyDoubleEncode from './mem-05-destroy-double-encode.tests.js'
import * as mem06DestroyRelease from './mem-06-destroy-release.tests.js'
import * as mem07ApplyReleaseRows from './mem-07-apply-release-rows.tests.js'
import * as mem08ParkedDuplicates from './mem-08-parked-duplicates.tests.js'
import * as mem09BatchCursor from './mem-09-batch-cursor.tests.js'
import * as mem10FreshStoreCursor from './mem-10-fresh-store-cursor.tests.js'
import * as mem11TailKeys from './mem-11-tail-keys.tests.js'
import * as mem12FullStateRetained from './mem-12-full-state-retained.tests.js'
import * as mem13SingleRowTail from './mem-13-single-row-tail.tests.js'
import * as mem14VisibilityPileup from './mem-14-visibility-pileup.tests.js'
import * as mem15InitialStateDiff from './mem-15-initial-state-diff.tests.js'
import * as mem16FlushLoops from './mem-16-flush-loops.tests.js'
import * as mem17FlushBatchRelease from './mem-17-flush-batch-release.tests.js'
import * as mem18SnapshotView from './mem-18-snapshot-view.tests.js'
import * as mem20InterruptedTrim from './mem-20-interrupted-trim.tests.js'
import * as memBacklog from './mem-backlog.tests.js'
import * as memSnapshot from './mem-snapshot.tests.js'
import * as memFootprint from './mem-footprint.tests.js'
import * as memDebounce from './mem-debounce.tests.js'
import * as memInitstate from './mem-initstate.tests.js'
import * as memTrimBytes from './mem-trim-bytes.tests.js'
import * as memOpen from './mem-open.tests.js'

import { runTests } from 'lib0/testing.js'
import { isBrowser, isNode } from 'lib0/environment.js'
import * as log from 'lib0/logging.js'

if (isBrowser) {
  log.createVConsole(document.body)
}
runTests({
  indexeddb,
  destroyBeforeOpen,
  hydrationInitstate,
  dbrefAbort,
  runnerSettle,
  runnerSyncThrow,
  snapshotAtomicity,
  openFailure,
  hydrationError,
  unloadWrite,
  errorPayload,
  errorListener,
  pendingStructs,
  corruptRow,
  corruptFlagAbort,
  snapshotErrors,
  peerDeps,
  lifecycleRunner,
  destroyTimers,
  flushBackoff,
  hydrationEncode,
  trimOwnRows,
  trimFailure,
  trimCommitAbort,
  trimWastedMerge,
  flushRetryExhausted,
  benchHarness,
  staleCursorAbort,
  pagehideRunner,
  visibilityDestroy,
  yjsPeerFloor,
  detachedUpdate,
  debounceRetryBackoff,
  mem01UnboundedBuffer,
  mem02OpenFailureLeak,
  mem03SyncedListener,
  mem04RequeueSuperset,
  mem05DestroyDoubleEncode,
  mem06DestroyRelease,
  mem07ApplyReleaseRows,
  mem08ParkedDuplicates,
  mem09BatchCursor,
  mem10FreshStoreCursor,
  mem11TailKeys,
  mem12FullStateRetained,
  mem13SingleRowTail,
  mem14VisibilityPileup,
  mem15InitialStateDiff,
  mem16FlushLoops,
  mem17FlushBatchRelease,
  mem18SnapshotView,
  mem20InterruptedTrim,
  memBacklog,
  memSnapshot,
  memFootprint,
  memDebounce,
  memInitstate,
  memTrimBytes,
  memOpen
}).then(success => {
  /* istanbul ignore next */
  if (isNode) {
    process.exit(success ? 0 : 1)
  }
})

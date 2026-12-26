# y-idb

> IndexedDB database provider for Yjs (Fork of [`y-indexeddb`](https://github.com/yjs/y-indexeddb)).
>
> Official documentation: [vrwarp.github.io/y-idb](https://vrwarp.github.io/y-idb/)

Use the IndexedDB database adapter to store your shared data persistently in
the browser. The next time you join the session, your changes will still be
there.

* Minimizes the amount of data exchanged between server and client
* Makes offline editing possible

## Getting Started

You find the complete documentation published online: [API documentation](https://vrwarp.github.io/y-idb/).

```sh
npm i --save y-idb
```

```js
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-idb'

const ydoc = new Y.Doc()
const provider = new IndexeddbPersistence('room-name', ydoc)

provider.on('synced', () => {
  console.log('content from the database is loaded')
})
```

## API

<dl>
  <dt><b><code>provider = new IndexeddbPersistence(<br/>
    docName: string,<br/>
    ydoc: Y.Doc,<br/>
    options: {<br/>
      writeDebounceMs?: number,<br/>
      durability?: 'default' | 'relaxed',<br/>
      transactionRunner?: &lt;T&gt;(work: () =&gt; Promise&lt;T&gt;) =&gt; Promise&lt;T&gt;,<br/>
      maxRetries?: number,<br/>
      trimSegmentRows?: number,<br/>
      trimFullCompactBytes?: number<br/>
    } = {}<br/>
  )</code></b></dt>
  <dd>
Create a y-idb persistence provider. Specify docName as a unique string
that identifies this document. In most cases, you want to use the same identifier
that is used as the room-name in the connection provider.

<b>Tiered trim.</b> When the updates store reaches
<code>PREFERRED_TRIM_SIZE</code> (500) rows, or the rows on top of the base
row outgrow the byte budget below (e.g. a large value that is overwritten
again and again), the provider trims it. The common trim is
<i>incremental</i>: the fresh tail of rows is folded into ONE delta row
with <code>Y.mergeUpdates</code> — O(new updates) work — so trim latency
and bytes written stay flat as the document ages. A <i>full
consolidation</i> (re-encode the whole document into a single row, which
also drops content Yjs has garbage-collected in memory) runs only when
delta rows have accumulated: when the trim would write the
<code>options.trimSegmentRows</code>-th (default 24th) of them, or when the
delta bytes (the fresh tail counted at its stored size) would reach
max(<code>options.trimFullCompactBytes</code> (default 1 MiB), the base
row's size) — bounding the database at roughly 2&times; the consolidated
document size. Both checks run before the tail is merged,
the row check before it is even read, so a full consolidation never also
merges a tail it would discard: on the aging benchmark (1–2.4 MB document)
that takes ~20 ms (30–40%) off each full trim's longest main-thread task,
and ~180 ms (68%) when the tail holds a full-state row. Explicit
<code>storeState(provider, true)</code> calls always consolidate fully.

A trim that fails (e.g. with a <code>QuotaExceededError</code> when the
origin is near its storage quota) backs off: until a trim commits, the
next one waits 2 s, 4 s, 8 s, ... (at most 256 s) after the write that
schedules it, instead of 1 s. Every attempt redoes the trim: it re-reads
and re-merges the rows written since the last committed trim, or
re-encodes the whole document; on an aged 1 MB document failing through
400 writes 5 s apart, the backoff makes that 14 attempts instead of 394,
and 17 MB instead of 477 MB offered to IndexedDB when every trim is a
full consolidation. It saves the work but frees no space. Explicit
<code>storeState</code> calls are never delayed.

An optional <code>options.writeDebounceMs</code> (default <code>0</code>, which
coalesces writes on a microtask) can be supplied to debounce and aggregate
updates; every 100 updates of a debounced batch are merged into one row.
Document updates are batched and written by an internal flusher that keeps at
most 1 in-flight flush transaction to reduce WebKit database transaction hangs
and silent write drops. Note that other operations
(<code>set</code>/<code>del</code>, periodic compaction, the page-hide flush,
and the final flush during <code>destroy()</code>) open their own
transactions; supply <code>options.transactionRunner</code> if all writes
must be strictly serialized. The exceptions are the writes on
<code>beforeunload</code> and <code>pagehide</code>: the page may be gone
right after these events, so they open their transaction immediately instead of
waiting for the runner (the write on <code>visibilitychange</code> to hidden
does go through the runner).

Edits still buffered when the page is reloaded or navigated away from are
written by these events, and every batch is committed as soon as it is queued.
WebKit discards a write that starts as late as <code>pagehide</code>, so there
it depends on <code>beforeunload</code>. An app that holds edits back itself
should apply them to the doc in a capturing <code>beforeunload</code> listener,
which runs before the provider's. Safari on iOS does not fire that event: there,
<code>await provider.flush()</code> before navigating.

An optional <code>options.durability</code> (default <code>'default'</code>,
which can be set to <code>'relaxed'</code>) controls the transaction
durability guarantee passed to IndexedDB. Using <code>'relaxed'</code> can
significantly improve write performance on some browsers/OS combinations by
allowing the browser to cache transaction writes.

An optional <code>options.transactionRunner</code> can be supplied to wrap
or delegate the execution of internal write transactions (such as syncs,
flushes, custom sets, or deletes) to a custom sequencer or global lock.
This is useful for coordinating serialization across different databases or
stores to prevent WebKit (Safari) transaction deadlocks/hangs.

An optional <code>options.maxRetries</code> (default <code>5</code>) controls
how often a failed write is retried with exponential backoff
(200ms, 400ms, 800ms, ...) before the <code>retry-exhausted</code> event is
emitted. Retrying then continues until a write succeeds, with the backoff
capped at 30 s (<code>MAX_RETRY_BACKOFF_MS</code>). Every attempt offers the
whole in-memory backlog, so retrying on a short cycle while the database
keeps failing and the app keeps editing would make the work grow
quadratically with the length of the failure; at the cap it is about 2
attempts a minute. Any successful write (a flush, or the page-hide write)
ends the failure episode and resets the backoff.
  </dd>
  <dt><b><code>provider.whenSynced: Promise&lt;IndexeddbPersistence&gt;</code></b></dt>
  <dd>
A promise that resolves once the initial content has been loaded from the
database (i.e. when the "synced" event fires). Note: if the provider is
destroyed before the initial sync completes, this promise never settles.
The stored rows are applied in one transaction. While the provider is the
doc's only <code>'update'</code> listener (e.g. a network provider is created
after <code>whenSynced</code>), it keeps Yjs from encoding that transaction
into a document-sized update that it would only discard.
  </dd>
  <dt><b><code>provider.on('synced', function(idbPersistence: IndexeddbPersistence))</code></b></dt>
  <dd>
The "synced" event is fired when the connection to the database has been established
and all available content has been loaded. The event is also fired if no content
is found for the given doc name.
  </dd>
  <dt><b><code>provider.on('error', function(error: Error))</code></b></dt>
  <dd>
The "error" event is fired when a database transaction or operation fails
(e.g. QuotaExceededError, aborted transaction). Failed update batches are
kept in memory and retried; while the database keeps failing, unwritten
updates stay in memory (see <a href="#memory">Memory</a>). A stored
update row that cannot be decoded (storage corruption,
a bad <code>writeSnapshot</code> payload) is skipped and reported here; the
remaining content still loads, "synced" still fires, and the next trim
consolidates fully, deleting the bad row.
  </dd>
  <dt><b><code>provider.on('retry-exhausted', function(error: Error))</code></b></dt>
  <dd>
The "retry-exhausted" event is fired when the write retry count has exceeded
the configured <code>maxRetries</code> limit (5 by default) after persistent
database transaction failures. It fires once per failure episode: the
provider keeps retrying at the capped backoff (and keeps emitting "error"
for each failed attempt) until a write succeeds.
  </dd>
  <dt><b><code>provider.set(key: any, value: any): Promise&lt;any&gt;</code></b></dt>
  <dd>
Set a custom property on the provider instance. You can use this to store relevant
meta-information for the persisted document. However, the content will not be
synced with other peers.
  </dd>
  <dt><b><code>provider.get(key: any): Promise&lt;any&gt;</code></b></dt>
  <dd>
Retrieve a stored value.
  </dd>
  <dt><b><code>provider.del(key: any): Promise&lt;undefined&gt;</code></b></dt>
  <dd>
Delete a stored value.
  </dd>
  <dt><b><code>provider.flush(): Promise&lt;void&gt;</code></b></dt>
  <dd>
Force-drain the buffered update queue immediately, bypassing the
<code>writeDebounceMs</code> timer. Resolves once every pending update
(including any that arrive while a write is in flight) has been committed, or
immediately when the queue is idle. While a write keeps failing it backs off
between attempts rather than hot-spinning: it waits for the scheduled backoff
retry until retries are exhausted (at the first failure with
<code>maxRetries: 0</code>); after that it does not wait out the capped
backoff but attempts at once and then on an exponential backoff of its own
(200ms doubling to 3.2s). Callers that need a time bound should race it
against a deadline.
  </dd>
  <dt><b><code>provider.destroy(): Promise</code></b></dt>
  <dd>
Close the connection to the database and stop syncing the document. This method is
automatically called when the Yjs document is destroyed (e.g. ydoc.destroy()).
  </dd>
  <dt><b><code>provider.clearData(): Promise</code></b></dt>
  <dd>
Destroy this database and remove the stored document and all related meta-information
from the database.
  </dd>
  <dt><b><code>writeSnapshot(<br/>
    name: string,<br/>
    update: Uint8Array,<br/>
    options?: {<br/>
      transactionRunner?: &lt;T&gt;(work: () =&gt; Promise&lt;T&gt;) =&gt; Promise&lt;T&gt;<br/>
    }<br/>
  ): Promise&lt;void&gt;</code></b></dt>
  <dd>
Module-level helper that writes <code>update</code> as the complete content of
database <code>name</code> (clearing any prior update rows) using this module's
own store layout, and resolves only after the transaction has committed — a
reload immediately afterwards cannot lose the snapshot. No live
<code>IndexeddbPersistence</code> may be bound to <code>name</code> while this
runs. The optional <code>transactionRunner</code> wraps the whole
open→commit→close unit.
  </dd>
  <dt><b><code>readSnapshot(<br/>
    name: string,<br/>
    options?: {<br/>
      transactionRunner?: &lt;T&gt;(work: () =&gt; Promise&lt;T&gt;) =&gt; Promise&lt;T&gt;<br/>
    }<br/>
  ): Promise&lt;Uint8Array | null&gt;</code></b></dt>
  <dd>
Module-level helper that reads the complete persisted state of database
<code>name</code> as one merged Yjs update, without constructing an
<code>IndexeddbPersistence</code> binding. Resolves <code>null</code> when the
database holds no updates (a missing database included); multiple rows are
merged with <code>Y.mergeUpdates</code>, so the result always hydrates a fresh
doc to the full persisted state. The optional <code>transactionRunner</code>
wraps the whole open→read→close unit.
  </dd>
</dl>

## Memory

* **Write buffer:** updates not yet written (before the database opens, during
  a long `writeDebounceMs` or while writes fail) are held in memory. Past 500
  buffered updates (`MAX_BUFFERED_UPDATES`) they are merged into one, so a
  backlog is a few buffers instead of one per edit. While writes fail, a
  backlog that has outgrown the document's encoded state is replaced by it, so
  it does not keep content that was overwritten since.
* **Stored rows:** every load reads all stored rows into memory, so they are
  trimmed by size as well as by number (see "Tiered trim" above).
* **Attaching to a loaded document:** only the content the database does not
  hold yet is written, not another copy of the whole document.
* **Failed open:** if the database cannot be opened, nothing can ever be
  written. The provider emits `error`, drops its buffer and stops buffering
  further document updates.
* **Destroy:** once `destroy()` has completed, the provider releases its update
  buffer and database handle, even if the app keeps a reference to it.
* **Flush:** concurrent `flush()` calls share one drain loop, so calling it
  often while writes fail does not pile up timers.

## License

y-idb is licensed under the [MIT License](./LICENSE).

It is a fork of [y-indexeddb](https://github.com/yjs/y-indexeddb) by
Kevin Jahns <kevin.jahns@protonmail.com>.

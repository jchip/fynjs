# fyn install performance

How fast fyn installs today, how an install runs, what we kept and dropped along the way, and what
is still open. The numbers come from pnpm's benchmark harness on a Mac and a 4-core Linux box.
See [pnpm-benchmark-replication.md](pnpm-benchmark-replication.md) for the rig, the fixture
(`alotta-files`, about 1.3k packages and 42k files) and how to run it.

## Where fyn stands

### Mac

A full run of pnpm's harness on 2026-10-04, with fyn at `683296f4`, npm 12.2.0, pnpm 11.28.2 and
pnpm 12.9.1, on Node 24.21.0. "fyn default" sets no store options, so on macOS it clones each
package dir from the central store with `@fynjs/reflink`. "fyn copy" turns the store off. Seconds,
one sample per cell, best in bold:

**15 ms / 200 Mbps**

| Scenario | npm | pnpm 11 | pnpm 12 | fyn copy | fyn default |
|---|---|---|---|---|---|
| clean | 13.51 | 9.00 | 18.01 | 5.87 | **5.82** |
| lockfile | **4.89** | 8.88 | 15.43 | 5.11 | 5.16 |
| cache | 6.22 | 6.08 | 2.98 | 4.35 | **1.70** |
| cache + lockfile | 4.43 | 5.13 | 2.87 | 4.17 | **1.61** |
| repeat | 0.71 | 0.32 | **0.04** | 0.09 | 0.10 |
| update | 2.10 | 2.09 | 2.82 | 1.70 | **1.49** |

**50 ms / 200 Mbps**

| Scenario | npm | pnpm 11 | pnpm 12 | fyn copy | fyn default |
|---|---|---|---|---|---|
| clean | 30.62 | 9.87 | 19.73 | 7.63 | **7.40** |
| lockfile | 8.10 | 9.20 | 16.70 | 5.24 | **5.13** |
| cache | 6.11 | 5.91 | 3.31 | 4.32 | **1.74** |
| cache + lockfile | 4.25 | 5.08 | 2.76 | 4.09 | **1.59** |
| repeat | 0.78 | 0.33 | **0.04** | 0.10 | 0.10 |
| update | 2.55 | 2.08 | 3.20 | 1.82 | **1.71** |

- **fyn's default is fastest on every row but two.** pnpm 12 wins repeat, which is startup, and
  pnpm 12 is a native binary. npm wins lockfile at 15 ms by about 0.25s, which is near noise.
- **Clean installs are 1.5x faster than pnpm 11 at 15 ms, and 1.3x at 50 ms.** Against npm the gap
  is 2.3x at 15 ms and 4.1x at 50 ms.
- **pnpm 12's installs are slow on macOS** because it creates files from 14 threads at once, and
  APFS slows down under that. `RAYON_NUM_THREADS=4` gets its clean install to about 10.5s. See
  [pnpm12-macos-perf.md](pnpm12-macos-perf.md).
- **The default matches copy on installs that download,** and is about 2.5x faster on warm-cache
  installs. The central store costs nothing extra.
- **Noise.** A second sample of the same build differed by 0.1-0.4s per row, so treat single
  differences under about 0.3s as noise.
- Raw results: `.temp/pnpm-bench/local-results-{15,50}ms-v15-683296f4.json`.

### Linux

The same harness on 2026-10-04, on a 4-core i5-4570T with ext4 and Node 24.21.0. The registry and
the latency proxy run on the same box. Same fyn build and manager versions as the Mac run. On
Linux, "fyn default" uses the central store with hardlinks. Seconds, one sample per cell:

**15 ms / 200 Mbps**

| Scenario | npm | pnpm 11 | pnpm 12 | fyn copy | fyn default |
|---|---|---|---|---|---|
| clean | 34.57 | 10.14 | **4.54** | 13.68 | 7.11 |
| lockfile | 12.44 | 5.94 | **3.30** | 11.32 | 4.66 |
| cache | 14.82 | 5.89 | **1.25** | 8.70 | 2.49 |
| cache + lockfile | 8.81 | 3.03 | **0.77** | 8.29 | 2.12 |
| repeat | 1.72 | 0.73 | **0.02** | 0.18 | 0.19 |
| update | 4.45 | 5.74 | **1.20** | 3.36 | 2.46 |

**50 ms / 200 Mbps**

| Scenario | npm | pnpm 11 | pnpm 12 | fyn copy | fyn default |
|---|---|---|---|---|---|
| clean | 62.80 | 10.79 | **4.97** | 14.67 | 8.57 |
| lockfile | 13.47 | 5.98 | **3.48** | 11.60 | 5.44 |
| cache | 14.79 | 5.91 | **1.19** | 8.74 | 2.47 |
| cache + lockfile | 8.94 | 3.08 | **0.77** | 8.23 | 2.23 |
| repeat | 1.73 | 0.75 | **0.02** | 0.19 | 0.19 |
| update | 5.04 | 5.65 | **1.20** | 3.47 | 2.92 |

- **fyn's default beats npm and pnpm 11 on every row.** pnpm 12 is faster still. It keeps all 4
  cores busy, while fyn's main thread is its serial limit.
- **Copy mode is about 2x slower than the default here.** Hardlinking from the store beats
  writing every file on this box.
- **These rows ran without `@fynjs/reflink`,** which isn't published yet, so fyn hardlinked with
  `linkSync` in the fs worker. With a Linux build of it installed, fyn at `683296f4` was
  0.25-0.5s slower on warm-cache rows. ext4 can't clone, so @fynjs/reflink only hardlinked, and
  that was slower than the worker. fyn now drops @fynjs/reflink once a package hardlinks with no
  clones. A rerun at `2d5a5b0c` on 2026-10-06 matches a same-day run without it:

  | fyn default | 15 ms without | 15 ms with | 50 ms without | 50 ms with |
  |---|---|---|---|---|
  | clean | 7.03 | 7.10 | 8.52 | 8.59 |
  | lockfile | 4.67 | 4.68 | 5.37 | 5.40 |
  | cache | 2.49 | 2.68 | 2.45 | 2.47 |
  | cache + lockfile | 2.11 | 2.15 | 2.22 | 2.23 |

  The 15 ms cache gap is noise. Three alternating `probe.sh` cache runs gave 2.46-2.49s with
  @fynjs/reflink and 2.45-2.47s without.
- **The registry shares the box.** It uses CPU the install could otherwise use, mostly serving
  packuments on clean installs.
- Raw results on the box: `~/bench/pnpm-benchmarks/local-results-{15,50}ms-v15-683296f4.json`.
  The reflink reruns are `-v15rl-2d5a5b0c` with it and `-v15norl-2d5a5b0c` without.

### Memory

Peak memory on 2026-10-06, both machines above, fyn at `d24b1a89`, same manager versions. This is
not the harness. Each manager installs `alotta-files` straight from registry.npmjs.org with no
latency proxy, under `/usr/bin/time` (`-l` on macOS, `-v` on Linux). Worker threads share the
process, so they are counted. The probe is `notes/blog-node-perf/mem-probe/`. MB, median of 3
rounds, with the range:

| Manager | Mac clean | Mac warm cache | Linux clean | Linux warm cache |
|---|---|---|---|---|
| npm | 705 (684-730) | 1,243 (1,223-1,263) | 610 (609-613) | 1,026 (1,015-1,031) |
| pnpm 11 | 1,434 (1,431-1,436) | 1,038 (1,033-1,082) | 976 (972-1,001) | 660 (659-663) |
| pnpm 12 | **474** (470-538) | **177** (176-179) | **399** (389-404) | **162** (162-166) |
| fyn | 672 (668-679) | 457 (453-466) | 841 (802-858) | 359 (355-361) |

Max RSS. "Warm cache" drops `node_modules` and the lockfile and keeps the cache.

- **pnpm 12 uses the least memory on every row.** fyn peaks 1.4x higher clean and 2.6x higher
  warm on the Mac. On Linux it's 2.1x and 2.2x.
- **fyn beats npm and pnpm 11 on a warm cache, and pnpm 11 clean.** npm uses less than fyn on a
  Linux clean install.
- **fyn's clean peak is higher on Linux.** fyn keeps downloaded tarball bytes until a worker stores
  them. The 4-core box likely drains that queue slower. A slow network the same morning gave Mac
  clean peaks of 577-654 MB.
- **macOS peak footprint** gives a wider gap: fyn 580 vs pnpm 12 203 clean, and 426 vs 132 warm.
- The registry was fast, so the probe's timings are usable as a side check. On the Mac, fyn's
  clean install took 3.9-4.3s and pnpm 12 took 12.9-14.4s. On Linux, pnpm 12 took 4.1s and fyn
  6.9-8.3s.
- Raw results: `.temp/mem-probe/results.ndjson` (Mac) and `results-linux.ndjson`, and
  `~/bench/mem-probe/` on the box.

## How an install runs

```
main thread   [ resolve: packument HTTP ][ fetch: tarball HTTP ][ place ]
fs workers      unzip, parse, trim        verify, untar,          copy or clone files,
                packuments                write store entry       return package.json
```

- **Resolve, then fetch.** Resolution fetches each packument to pick versions. Tarball downloads
  start after the whole tree resolves, because a package's `node_modules` dir depends on promotion.
- **The main thread is the limit.** It stays nearly saturated through resolve and fetch, running
  HTTP, resolution and job dispatch. Every change that paid off either moved work off it or cut
  work from it.
- **fs workers do the CPU and disk work.** The pool uses cores - 1 workers, capped at 8. Jobs use
  sync fs calls, so each one is a single message instead of many async hops.

## Copy, hardlink or clone on APFS

Measured on 2026-10-02 on the Mac above, with fyn's replicate step.

| Placing | copy | hardlink | clone each file | clone each package dir |
|---|---|---|---|---|
| 314 packages, 6,979 files | 702 ms, 138 MB disk | 1,015 ms, 2.7 MB | 555 ms, 2.3 MB | - |
| alotta-files store, 1,294 packages, 37.6k files | 4.85s | - | 3.18s | **0.61s** |

- **Hardlinks are slower than copies on APFS.** Each new file costs metadata work, however it's
  made. Only one `clonefile(2)` per package dir escapes that. On ext4, hardlinks are near instant.
- **Node can't clone on macOS.** libuv's `COPYFILE_FICLONE` makes a full copy there, checked with a
  1 GB file. fyn clones through `@fynjs/reflink`.
- The 37.6k-file row ran 15 packages in flight. Per-file clones went through `@fynjs/reflink`'s
  `cloneFiles`, and the dir clones through its `cloneDir`.

**Freshly written files clone just as fast.** On 2026-10-06 we wrote real package files fresh,
then placed them right away, after `sync`, or after a 35s wait. 15 packages in flight, through
the same `cloneFiles` and `cloneDir`. Median ms, 5 rounds at 12k files and 3 at 28.5k, shuffled:

| Placing | right away | after `sync` | after 35s |
|---|---|---|---|
| 12k files, 65 MB: clone each file | 685 | 689 | 738 |
| 12k files: clone each package dir | 130 | 123 | 143 |
| 12k files: copy | 1,365 | 1,341 | 1,345 |
| 28.5k files, 220 MB: clone each file | 1,876 | 1,919 | 2,003 |
| 28.5k files: clone each package dir | 340 | 327 | 339 |
| 28.5k files: copy | 2,887 | 2,913 | 2,860 |

- Every gap is within about 7%, and the 35s wait is the slowest column. Copy doesn't change
  either.
- So clone losing on cold installs isn't about fresh files. The extra pass is the likelier
  cause: each file goes into the store, then gets placed again.
- Not covered: cloning while other threads are still writing, as a real cold install does.
- The probe is `notes/blog-node-perf/clone-probe/`.

## What we kept

Each benefit was measured right after the change landed, on the platform shown, one or a few samples.
Mac rows are at 15 ms unless noted. Linux is the 4-core box above.

### Metadata

| Change | Benefit |
|---|---|
| Fetch packuments gzipped. A worker unzips, parses and trims each one, and keeps fyn's trimmed copy with its etag | Linux clean 14.3s → 11.6s, resolve 7.4s → 4.3s |
| The worker returns trimmed packuments as JSON text, cheaper than an object graph | Linux resolve 4.3s → 4.1s |
| Fetch npm's abbreviated packuments, about a third the size. Full ones only for lock time or install scripts | Linux clean 8.8s → 7.9s, resolve 4.1s → 3.1s |
| Keep a trimmed copy of each packument for warm installs: 27 MB against 179 MB of full JSON | Mac copy cache row 5.20s → 4.46s, peak memory 1,006 MB → 645 MB |
| Parse each version once when sorting, and only scan the majors a range allows | Resolving the fixture's ranges 44 ms → 19 ms |
| Default registry sockets 15 → 32, see [pnpm-benchmark-replication.md](pnpm-benchmark-replication.md) | Mac 50 ms copy clean 13.0s → 8.46s, no cost at 15 ms |

### Tarballs and the central store

| Change | Benefit |
|---|---|
| Untar and place store files in fs workers, with a faster in-memory untar | Linux clean 21.4s → 14.3s, lockfile 13.9s → 7.3s |
| Store tarballs download as bytes and skip cacache. A worker checks integrity and untars from memory | Linux clean 11.6s → 9.3s, lockfile 7.3s → 5.7s |
| Store and package dir setup in the workers. Missing entries aren't stat'd again | Linux clean 9.0s → 8.8s |
| The untar worker hashes the tree, writes tree.json and renames the entry into place | Linux lockfile 5.5s → 5.0s |
| The whole store protocol runs in the worker. The place job returns package.json | Linux clean and lockfile about 0.45s faster |
| Validate cache hits with a sync scan in the worker, not about 43k async stats on the main thread | Linux cache 3.1s → 2.47s |
| Skip the cacache check for store packages, cache auth per host, make each store dir once | Linux clean 7.5s → 7.4s, cache 3.18s → 3.1s |
| One `cloneDir` per package on macOS, a single `clonefile(2)` per dir | Mac clone clean 14.70s → 10.00s. Replicating the fixture 0.61s against 3.18s per-file |
| Store writes happen in the extractor, not the download slot | Mac 50 ms clone clean 2.3s faster |
| Store hash from the tar headers untar already read | Mac clone clean 9.63s → 9.35s at 15 ms |
| Clone mode is the default on macOS when `@fynjs/reflink` can clone dirs | Mac warm-cache installs 2.5x faster than copy |
| Drop `@fynjs/reflink` once a package hardlinks with no clones, and `linkSync` in the workers | Linux with @fynjs/reflink installed, cache 2.87s → 2.47s at 50 ms |

On the Mac, the worker and fetch changes together cut the default clean install by 2.0-2.2s and
lockfile by 1.8-1.9s. The default stopped paying the store's 2s cost on installs that download.
Abbreviated packuments and the changes after them cut another 0.7-1.0s off clean.

### Main thread and startup

| Change | Benefit |
|---|---|
| Set `agent.protocol` in `getAgent`, so requests don't work it out from a stack trace | About 230 ms main thread, Linux clean 7.9s → 7.6s |
| Send worker job data as a transferred copy of just its bytes, not the whole backing ArrayBuffer | 75 MB → 11 MB copied for packuments, 130 MB → 64 MB for tarballs. Linux about 0.05s |
| `module.enableCompileCache()`, lazy-load pacote, cacache and arborist, require `http` at runtime | Startup 131 ms → 95 ms |
| Skip fyn's own cache and store dirs in the no-change mtime scan | Mac repeat install 0.35s → 0.15s |

## What we dropped

| Tried | Result | Why |
|---|---|---|
| `--always-fetch-dist` | Mac copy clean 7.74s → 14.0s | Resolve waits for each extraction |
| Start downloads into cacache as versions resolve | Mac copy clean 7.74s → 9.59s | 1,300 downloads queued ahead of the ones extraction needed |
| Fill the store while resolve runs, queue of 4 to 16 | Mac clean flat or 0.5s slower. Linux at most 0.16s, resolve 0.35s slower | Tarball HTTP competes with packuments for the main thread and sockets |
| Packument fetches in the workers | Mac clean 6.54s → 6.73s. Linux 0.3s slower | Each worker carries its own HTTP stack and connections, so total CPU goes up |
| Tarball downloads in the workers | Linux clean and lockfile 0.7s slower | Same as above |
| Native Rust untar | 3.35s on 4 threads against 3.32s for node-tar | Extraction is bound by the filesystem creating files |
| `UV_THREADPOOL_SIZE=16` | Mac about 0.2s slower | Not the bottleneck |
| More extract concurrency, fewer workers, lower worker priority | No change | Not the bottleneck |
| `--max-semi-space-size=64` | 0.08s | GC is not the lever |
| Deferring clones, or cloning from `node_modules` into the store | No change | Same disk work in another order |
| Queueing 2-3 jobs per worker to avoid wakeups | No change in send time | Wakeups cost a few µs |
| Removing both `ensureProperPkgDir` checks | Under 0.1s | They aren't duplicates, so they stay |
| Async `mkdirp` for package dirs | No gain | Moved mkdir work into the thread pool, where it competes with clones |
| Code splitting the bundle | Not shipped | Breaks the `__filename` banner. The compile cache covers most of the parse cost |
| Parse packument versions on first read: a JSON Lines trimmed file (format 3) and a `Proxy` on `versions` | `parseTrimmed` 334 ms → 152 ms. Linux cache 2.48s → 2.42s, clean 7.02s → 6.98s (noise) | Parked on `perf/lazy-packument-versions`. Too small to justify a new cache format |
| V8 startup snapshot | 125 ms → 90 ms, only with `--snapshot-blob` | Parked, see [fyn-v8-startup-snapshot.md](fyn-v8-startup-snapshot.md) |

## Still open

- **Extraction drains after the last tarball arrives.** Each extract job still makes a few
  main-thread hops, so jobs wait while workers idle. Recent main-thread cuts shrank this. It
  hasn't been measured again.
- **Trimmed packuments are parsed twice.** A worker parses and trims each one, then the main thread
  parses the trimmed JSON.
- **Messaging.** What's left is serialization on a busy main thread. The place job sends file
  lists, and the store job returns trees. A worker could read `tree.json` itself.
- **Memory.** Downloaded bytes wait in memory until their store job runs. Max RSS stays under 1 GB
  on the benchmark. A cap on bytes waiting to be stored would bound it for very large installs.
- **Downloads during resolve, later.** Filling the store while resolve runs gave no gain, because
  tarball HTTP competes with packuments for the main thread and the sockets. It is worth another
  try once each tarball costs the main thread much less.

# Garbage collection and neighboring terrain on Ultra

The [first crossing investigation](performance-chunk-crossings-2026-12-28.md)
found a second burst of work at the end of a terrain fade. This follow-up
uses `ddd45a4` as the baseline. Its prefetch, draw distance, shadows, voxel
detail and transition duration stay enabled in both builds.

I tested two stages separately. The first pass reduced allocations and
neighbor rebuilds. The final version also changed how cached detail
returns when the browser has no idle time. The [final checks](#final-checks)
compare fresh builds against the same baseline. All results below use
the first pass unless marked as final.

## What happens when a strip leaves the view

A diagonal crossing can retire 37 standard chunks at once. Once a fade
finished, removal marked thousands of small partitions dirty, including
empty partitions and neighbors with no touching cells. Each newly built
opaque part also created a Three mesh even when a larger batch provided the
only draw. Cold offline saves added simultaneous generation, parsing and
compression of the distant terrain.

The engine now checks matching cells on the shared face of two immutable
partitions. A solid face stays visible through glass. Glass against glass
is hidden. This check uses the cells that were actually removed, including
on wrapped edges. Mutable neighbors keep conservative invalidation.

After the fade, a pristine outgoing chunk with up to 128 partitions can
retire its draws and collision data together. Edits, work in flight, pending
remote changes, cross-layer publications and larger buildings keep their
queued paths. A returning player gets the usual readiness and collision
checks. The fast path never retires an active chunk in the world streamer.

Repeated details reuse a result only after comparing every sparse cell and
halo token, height, vertical origin and color table. Each of 1,024 cache
sets has a shared 4 KiB allowance and at most four results. This bounds the
input and mesh arrays at 4 MiB per layer, excluding JS bookkeeping and the
shared color lookup. Location-dependent shading and edited partitions bypass
this cache. The worker expands sparse input directly into its WASM scratch
and transfers all four attribute ranges in one buffer.

Opaque parts can now feed a merged draw directly. Use `meshChunkCount` to
count parts and `getMeshChunk(key)` to inspect one mesh. The older
`MicroVoxelLayer.meshChunks` property still returns a live native Map.
Requesting that Map materializes all its individual meshes, so the debug
HUD uses the count instead.

## Measured work on the same flight

Chrome 159 used hardware WebGPU on an Apple M1 Pro at 2560 × 1440. Ultra
kept a 25 × 13 near window. A development build with all 128 distant zones
loaded followed the controller from (8200, 185, 1032) in Copper Metropolis.
It traveled about 345 m through 15 paired crossings, then held still for
150 frames. These counters came from a separate instrumented run. Both
versions used 972 fixed simulation inputs at 1/60 s each while actual
elapsed time and streaming budgets followed the browser clock.

| Work across the flight | Baseline | First pass | Final |
| --- | ---: | ---: | ---: |
| Surviving neighboring partitions newly queued during removal | 493 | 197 | 197 |
| Nonempty snapshots packed | 15,097 | 14,630 | 14,630 |
| Exact results reused | 0 | 10,674 | 10,671 |
| Snapshots requiring worker meshing | 15,097 | 3,956 | 3,959 |
| Merged draws built | 1,307 | 1,082 | 1,078 |
| Median time to full near readiness after crossing | 533 ms | 450 ms | 450 ms |
| Longest time to full near readiness | 767 ms | 533 ms | 533 ms |
| Median time for fades to settle | 417 ms | 416 ms | 417 ms |
| Near chunks ready at the end | 325 | 325 | 325 |

Readiness is the first frame after the last incomplete sample before the
next crossing. All three runs settled in all 15 windows. Each optimized
build retired 14,712 partitions in 426 whole chunks. Overall the final
build queued 60% fewer surviving neighbors for rebuilding and required
74% fewer worker mesh jobs.

On the same route under a 2× CPU slowdown, the baseline reached stable
readiness in 12 of the 15 windows. Both optimized builds reached it in
all 15. All three ended with 325 ready chunks. The respective worker job
counts were 14,953, 3,950 and 3,953. For the final build the median time
to stable readiness was 516 ms and the slowest window took 667 ms.

## Geometry checks

For 960 seeded neighboring partition pairs, I compared the shared-face
test against the WASM mesher. Each case meshed a partition with and without
its neighbor and compared positions, normals, colors, indices and material
ranges. The test included all six directions, translucent and opaque cells,
dense and sparse inputs, and 320 cases across wrapped edges. All 613 cases
that changed the result requested a rebuild. All 347 unchanged cases
skipped it.

For these checks each browser callback supplied exactly 1/60 s to the
simulation clock. The old and new builds followed all 972 positions on
each route, including a stationary tail. Each route crossed 15 diagonal
boundaries. Both finished with 325 matching active keys and empty work
queues. The checks compared geometry after settling and looked up every
generated cell in the published collision data.

| Matching checksums | Straight flight | Out and back |
| --- | ---: | ---: |
| Standard triangles | 1,237,058 | 1,293,080 |
| Individual micro meshes | 10,367 | 11,823 |
| Micro triangles before and after batching | 128,656 | 148,980 |
| Published collision cells | 528,928 | 631,880 |
| Mismatched cell colors | 0 | 0 |

For a separate visual check, Copper Metropolis and Aether Archipelago
each rendered 12 fixed poses, including a 74-chunk transition and reversal.
The camera, targeting, active counts and transition counts matched.
At most 598 of 3,686,400 pixels differed in any Copper frame and 43 in
Aether. Two runs of the updated build differed by up to 606 and 31 pixels
respectively. These images include asynchronous scene updates.

## Main-thread collections during cold offline movement

Each offline production run used fresh browser storage, actual keyboard
input and a 2× Chrome CPU slowdown. A climb followed by a diagonal descent
covered about 219 m and ended at ground level. The renderer continued
generating distant zones. The browser switched callback rate during testing.
I excluded runs with mismatched cadence and repeated the comparisons
separately at 30 and 60 Hz. The simulation used real time. Each build
ran twice in the order baseline, updated, updated, baseline. Each row
gives the per-run mean unless marked as a maximum. Timing excludes worker
threads, startup and teardown and includes collections between callbacks.

| Main-thread GC per run | Baseline 60 Hz | First pass 60 Hz | Baseline 30 Hz | First pass 30 Hz |
| --- | ---: | ---: | ---: | ---: |
| Complete intervals | 1,719 | 1,719 | 859 | 859 |
| Minor collections | 41 | 29.5 | 47 | 38.5 |
| Total minor time | 134.7 ms | 86.2 ms | 232.2 ms | 157.3 ms |
| Major collections | 6 | 3.5 | 6 | 4.5 |
| Total major time | 59.1 ms | 30.7 ms | 56.7 ms | 42.5 ms |
| Combined time | 193.7 ms | 116.9 ms | 288.9 ms | 199.8 ms |
| Longest single major collection across both runs | 12.62 ms | 10.65 ms | 12.58 ms | 11.71 ms |

Measured GC time fell by about 40% at 60 Hz and 31% at 30 Hz. A single
major collection can still consume most of a 60 Hz frame. At 60 Hz,
four of five baseline intervals over 25 ms overlapped a collection.
In the updated build three of four overlapped a collection. The longest
of those took 26.9 ms, with 10.5 ms of animation callback work. A 15.5 ms
idle callback for terrain ran after its timeout with zero idle budget.
That callback included a 10.65 ms major collection.
At 30 Hz all intervals exceeded 25 ms even during light work.
None exceeded 50 ms. A collection overlapping a slow interval alone
cannot tell us how long the same interval would have lasted without GC.

## Offline movement without tracing

For this comparison I disabled tracing and wrapped animation callbacks
to time their work. Each pair of runs per build used the same input,
Ultra settings and a fresh browser profile. Each block ran in the order
baseline, updated, updated, baseline. Callback interval checks every
80 samples kept runs with a different cadence out of the same block.
The benchmark excludes the first callback without a measured predecessor.
Percentiles use the sorted values from both runs at index floor(p × count).

The 2× CPU slowdown flights covered 218 to 220 m and crossed ten chunk
boundaries on each horizontal axis. The 16.67 ms threshold measures how
often callback work alone used a 60 Hz frame budget. A long interval
here exceeds 1.5 times the nominal period for its block.

| Two flights per build | Baseline 60 Hz | First pass 60 Hz | Baseline 30 Hz | First pass 30 Hz |
| --- | ---: | ---: | ---: | ---: |
| Complete intervals | 3,438 | 3,438 | 1,718 | 1,718 |
| Callback work P95 | 15.4 ms | 14.8 ms | 18.1 ms | 17.2 ms |
| Callback work P99 | 18.1 ms | 17.5 ms | 21.9 ms | 19.8 ms |
| Callback work over 16.67 ms | 77 | 68 | 178 | 112 |
| Maximum callback work | 25.4 ms | 28.1 ms | 28.1 ms | 23.3 ms |
| Start-to-start interval P99 | 20.1 ms | 19.4 ms | 35.4 ms | 34.8 ms |
| Long intervals | 7 | 2 | 0 | 0 |
| Longest interval | 28.8 ms | 28.9 ms | 41.9 ms | 39.9 ms |

At 60 Hz the upper tail improved modestly and the worst single callback
took longer. Two runs per build give little precision for rare spikes.
The 30 Hz and 60 Hz blocks were collected at different times on the
same machine. Compare the builds within each block only.

Without CPU throttling, the shorter 208 m flight at 60 Hz had 2,098
complete intervals per build. Callback work at P99 went from 8.0 to
7.6 ms. Both builds stayed under 16.67 ms of callback work throughout.
The P99 interval between callback starts was 18.6 ms in both.

### Street walking

On an 88 m street walk at 60 Hz with the same 2× CPU slowdown, the
first two runs per build had 23 callbacks above 16.67 ms on each build.
I added a second block in reverse order and retained all eight runs.
Across 4,196 complete intervals per build, callback work at P99 fell
from 17.1 to 16.4 ms. The count above 16.67 ms fell from 49 to 38.
The P99 start-to-start interval fell from 20.3 to 18.8 ms, and the count
above 25 ms fell from six to one.

The saved end positions varied by 0.8 m and one landed exactly on a
chunk edge. Comparing only the first 960 samples of every walk excluded
that edge. The result was similar, with callback work at P99 going from
17.3 to 16.5 ms and the same counts above 16.67 ms.

## Where the memory went

On a separate 630-frame flight with local generation running, Chrome's
16 KiB allocation sampler estimated 460.2 MiB before and 334.4 MiB after.
The share attributed to `MicroVoxelLayer.ts` by the nearest TypeScript
frame fell from 86.3 MiB to 28.3 MiB. These are cumulative sampled JS
allocations, including collected objects. They exclude worker heaps. Both
runs followed the same 264.6 m path through 12 crossings with no stationary
tail. This workload includes generation still in progress at the end.

An additional run instrumented explicit typed-array and ArrayBuffer
constructors on the same flight. It counted 386.8 MiB of new storage
before and 53.8 MiB after. This estimate excludes views over existing
buffers and misses native allocations. In both runs 444 standard meshes
were published. Their attributes, indices and detail payloads grew from
60.5 to 91.6 MiB because the worker now prepares aligned WebGPU buffers
before transferring ownership. The main thread avoids widening those
arrays on arrival. These measurements use separate instruments and
cannot be added to the V8 sampling estimates.

An independent message and heap diagnostic on the offline descent counted
10,655 micro mesh requests before and 2,764 after. The median V8 heap used
fell from 115.5 to 91.8 MiB and median backing storage from 619.5 to
556.6 MiB. These are main-thread runtime counters. They exclude GPU memory
and do not describe the browser's whole-process footprint.

Large local snapshots now travel as immutable Blobs shared by the cache
writer and parser. The generation worker delivered 455.6 MiB in typed
arrays across 59 zones before, then 4.6 MiB in arrays and 458.9 MiB in
Blobs across 60 zones. The payload still exists. Sharing avoids cloning
large arrays when the main thread forwards fresh levels. An offline reload
decoded cached levels and verified gzip round trips, lengths and manifest
digests for all six sample sizes of a saved zone. The disk format is unchanged.

I also measured completed GPU batches separately from callback timing.
With the world resident, each view ran 48 batches of eight renders.
Throughput went from 185.58 to 194.46 renders per second while stationary
and 192.47 to 203.71 while turning. This single run per build checks for
a large rendering regression. It cannot measure displayed frame rate or
predict movement stalls.

## Restoring cached detail on a busy renderer

I forced the idle callback to time out on every slice and used the 2×
CPU slowdown. Limiting publication to one job per slice left 184 of 325
near chunks ready on stopping, compared with 190 without the limit.
The P99 slice duration also rose from 2.3 to 2.5 ms. I discarded that limit.

The original queue sorted all pending entries again on every slice. The
new queue groups keys once when the window changes, using the larger
wrapped distance along the two axes. Equal distances keep insertion
order. This cut time spent restoring detail from 133 to 117 ms on
average, but a 50 ms timeout still left over 100 chunks queued on average.

I compared shorter retries after a timeout while cached detail remained
queued. Each row combines two runs with the same 822 moving inputs,
150 stationary inputs and 15 crossings at 60 Hz. Queue length, ready
count and time to stable readiness are means. Interval P99 and counts
use all 1,942 complete callback intervals per row.

| Queue and retry | Pending while moving | Ready on stopping | Time to 325 | Interval P99 | Over 25 ms | Longest |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Repeated sort, 50 ms | 112.0 | 182.5 | 1,651 ms | 19.3 ms | 2 | 32.8 ms |
| Distance groups, 50 ms | 112.7 | 186.5 | 1,525 ms | 19.0 ms | 2 | 31.6 ms |
| Distance groups, 16 ms | 11.9 | 324.5 | 9 ms | 20.5 ms | 5 | 31.2 ms |
| Distance groups, 24 ms | 17.3 | 325 | 0 ms | 20.6 ms | 4 | 28.3 ms |
| Distance groups, 32 ms | 30.9 | 325 | 0 ms | 20.1 ms | 3 | 39.4 ms |

The final code retries after 24 ms. Both runs had all 325 chunks ready
on stopping, with less pending work during movement than the 32 ms retry.
There is a trade-off. Doing more work during movement raised the P99
interval by 1.3 ms compared with the first pass under this forced load.
The difference between three and four long intervals is too small to
rank the retries reliably. The normal wait remains 50 ms after a real
idle slice or when the queue empties. The 1 ms timeout budget is checked
between units of work. An individual unit or a collection can exceed it.

## Final checks

The final version matched both 972-position geometry and collision runs.
The two 12-pose visual comparisons also matched the camera, targeting
and transition counts. At most 176 pixels differed from the baseline in
Copper Metropolis and 36 in Aether Archipelago.

I extracted the final distribution into a new directory and served it
from loopback. A fresh Chrome profile selected Ultra at 2560 × 1440,
entered the world and held forward for 120 frames. The check recorded
no external HTTP requests, page exceptions or WebGPU validation errors.
A separate reload issued nine cache decode requests and avoided generating
any of the nine previously saved zones again. All six saved sample sizes
passed integrity checks.

I then flew six out-and-back trips on each build, 126 m each way, for
1,512 m and 72 paired crossings. Every return settled at the same position
with 325 ready chunks, 13,334 mesh parts, 247 render meshes and no pending
collision work. I requested a full collection at each checkpoint to
measure retained memory. The movement timings use no forced collections.

| After six returns | Baseline | First pass | Final |
| --- | ---: | ---: | ---: |
| Main-thread V8 heap in use | 123.19 MiB | 93.16 MiB | 93.20 MiB |
| Backing storage | 617.73 MiB | 615.88 MiB | 615.88 MiB |
| Cached results | 0 | 3,412 | 3,411 |
| Cached input and result arrays | 0 | 2.49 MiB | 2.49 MiB |

On the final build the cache held 2.49 MiB after the first trip and
remained at that size to two decimal places. The V8 heap grew by
0.65 MiB between the first and last returns. This test covers repeated
visits to one route. The cache limit also applies when visiting new areas.

### Cold offline flight on the final build

I repeated the 2× CPU slowdown test on the packaged offline files with
the same 60 Hz callback cadence. The four runs used fresh storage in
baseline, final, final, baseline order. Each build covered 218 to 220 m per run and
crossed ten chunk boundaries on each horizontal axis. The untraced runs
gave the following timings across 3,438 complete intervals per build.

| Two flights per build | Baseline | Final |
| --- | ---: | ---: |
| Callback work P50 | 10.7 ms | 10.4 ms |
| Callback work P95 | 15.1 ms | 14.6 ms |
| Callback work P99 | 17.4 ms | 17.2 ms |
| Maximum callback work | 23.9 ms | 22.0 ms |
| Callback work over 16.67 ms | 58 | 51 |
| Start-to-start interval P99 | 19.6 ms | 18.9 ms |
| Intervals over 25 ms | 5 | 2 |
| Longest interval | 27.0 ms | 27.4 ms |

The two final runs had zero and two long intervals respectively.
The baseline runs had two and three. The P99 interval improved more
than the P99 callback work. The longest interval was 0.4 ms worse.
With so few rare events the size of the change in their rate is uncertain.

### Collections on the final build

I repeated the four flights with main-thread GC tracing enabled. Each
flight contributed 1,719 complete intervals over 28.65 to 28.70 s.
The table gives per-flight averages except for the two maxima. Durations
are rounded after summing the events for each run.

| Main-thread collections | Baseline | Final |
| --- | ---: | ---: |
| Minor collections | 41.5 | 29 |
| Minor collection time | 129.1 ms | 86.1 ms |
| Major collections | 5.5 | 4 |
| Major collection time | 55.4 ms | 39.3 ms |
| Total collection time | 184.5 ms | 125.4 ms |
| Longest minor collection | 5.96 ms | 8.18 ms |
| Longest major collection | 11.51 ms | 10.98 ms |

The two baseline flights spent 188.46 and 180.53 ms in GC. The final
flights spent 124.65 and 126.06 ms, about 32% less on average. A single
minor collection could still take longer on the final build.

Five of the six baseline intervals over 25 ms included GC. All three
such intervals on the final build included a major collection, lasting
9.65 to 10.98 ms. Across both final runs, the eight intervals containing
a major collection had a median of 23.1 ms. The 3,372 intervals without
a collection had a median of 16.7 ms. The longest traced interval lasted
29.6 ms, including 29.2 ms of callback work. The 9.65 ms collection fell
within that interval. These durations overlap. Adding them would double
count work. Traced intervals do not enter the untraced table.

### Street walking on the final build

Two untraced 60 Hz walks per build followed the same street with 2× CPU
slowdown. Each build contributed 2,098 complete intervals. The P99
callback workload fell from 16.6 to 15.5 ms. Work exceeded 16.67 ms in
20 callbacks on the baseline and 13 on the final build. The P99 interval
fell from 19.5 to 18.4 ms. Intervals above 25 ms fell from three to one.
The longest intervals were 28.4 and 25.6 ms respectively.

The walks covered 88.0 to 88.5 m. One ended on the next boundary. Using
only the first 960 samples per run gave 1,918 intervals per build before
that boundary. The P99 interval fell from 19.6 to 18.4 ms. The sole
interval above 25 ms on the final build was in the excluded tail.

## Repeating the frame diagnosis

Run from the repository root with Chrome and hardware WebGPU. Use fresh
output names. The first run measures timing. The second enables GC tracing.

```sh
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --cpu-rate 2 --out /tmp/ultra-motion.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --cpu-rate 2 --gc --out /tmp/ultra-motion-gc.json
```

This built-in route uses 12 diagonal crossings on a fully loaded world.
The cold offline descent and the 15-crossing diagnostic exercise different
workloads. Compare identical routes and frame counts. Read
`run.cadence.blockMedianMs` first. A change in the typical callback
interval can affect both travel distance and the number of gaps over
25 ms. `longGaps` and `longGapsWithGC` use 1.5 times the local median.
This identifies isolated spikes. Check the medians for sustained changes.
Read `run.gc.major`, `run.gc.minor` and `run.samples[i].gcMs` alongside the
same sample's `gap` and the preceding sample's `cpu`. The first sample
has no preceding measured interval. Tracing adds overhead. Callback starts
alone cannot establish compositor presentation times.

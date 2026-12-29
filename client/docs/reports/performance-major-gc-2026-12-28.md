# Ultra terrain streaming and major GC during movement

## Findings

At normal speed, Chrome recorded **61 → 38 main-thread major collections**
and **490.03 → 319.67 ms** of total pauses across 28,470 traced intervals
per build. That is a 34.8% reduction in cumulative pause time. Six long
intervals overlapped a major collection on the reference and two did on
the update. The longest major pause fell from 13.91 to 11.20 ms.

The total number of long intervals at normal speed went **up**. The traced
sample went from 6 to 12 and the untraced sample from 2 to 6. The new build
still has occasional stalls. Lower collection frequency is the most
consistent improvement. Some pauses still take most of a 16.67 ms frame budget.

- Across the 16 adjacent baseline and update pairs with tracing, every
  pair had fewer major collections and less cumulative major pause time.
  The longest individual pause fell in nine pairs and rose in seven.
- The continuous flight covered 2,721.6 m and 120 chunk-center changes
  per run. In three successive 36-second simulation windows the updated
  build recorded 4, 4 and 3 major collections on the first flight,
  then 3, 4 and 3 on the second. The reference recorded 5, 5 and 5
  on the first, then 4, 5 and 3 on the second. All four crossed the seam at frame index 3,476.
- At 2× CPU slowdown the untraced sample improved from 22 to 15 long
  intervals. Its worst gap still rose from 33.5 to 36.2 ms. The traced
  sample had 14 → 13 long gaps overlapping major collection. In its
  worst updated interval (41.3 ms), 16.33 ms of GC fell *inside* the
  animation callback. Adding callback and collection time would
  double-count that pause.

## What changed

- Workers retain a reusable generation buffer for each voxel channel.
  Published chunks omit trailing default blocks, colors and materials.
  Bounds use actual values, including edits to air. Point queries read
  implicit defaults. Mutable full-array access and independent remesh
  requests still materialize the complete channels. Cache admission
  reserves the full editable footprint.
- Positions, normals, colors and indices travel in one allocation with
  exact view lengths. After removing all draws the owner can return a
  matching buffer to the generator. The pool holds at most 32 buffers,
  1 MiB each and 8 MiB in total. It never reuses live GPU attributes.
- Large immutable voxel mip ranges stay in Blobs until the LOD worker
  needs them. Local cache compression, IndexedDB access and decoding can
  run on the snapshot worker. The page fallback uses the same format,
  namespaces and eviction rules. Network snapshots still pass the
  digest check. Tokens guard delayed results, including linked zones.
- Voxel batches create a second generation only when needed and skip
  unused heightfield sides. The delayed partner retains its original
  sort position. The renderer shares immutable CPU quad arrays, updates
  ordered source membership incrementally and reuses draw-list scratch
  space. Independent GPU objects retain their disposal lifetimes.
- Micro collision ranges share small pages owned by the same chunk
  publication. Bent ray queries reuse sample storage with overflow
  handling. The world keeps the existing LOD rules and coverage window.

## Measured movement

All arrows show the reference followed by the update. Each build contributed 66,790 complete intervals across 30 launches. Every run used Copper Metropolis. The two builds alternated in blocks of four (ABBA). The second short flight block at each CPU setting reversed that order (BAAB), both with and without tracing. No run was selected for having the best frame time.

Total host CPU use just before accepted starts ranged from 10% to 25% (median 12%). The Node controller recorded 1,050 complete two-second observations inside the movement windows, including the browser. Activity ranged from 16.8% to 62.7% (median 27.3%).

### Natural main-thread major collections

Counts and pause totals cover every run in each traced group. The overlap column counts intervals longer than 25 ms with at least one major collection inside them. A collection spanning an interval boundary contributes only the overlapping time to each interval.

| Route | Runs per build | Intervals per build | Events | Total ms | Longest ms | Long gaps with major GC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Local flight, 1x | 4 | 8,636 | 19 → 13 | 157.76 → 109.99 | 10.70 → 11.18 | 1 → 0 |
| Local flight, 2x | 4 | 8,636 | 18 → 12 | 277.36 → 192.88 | 20.33 → 19.53 | 12 → 12 |
| Continuous flight, 1x | 2 | 12,958 | 27 → 21 | 241.30 → 179.89 | 13.91 → 11.20 | 5 → 2 |
| Cold takeoff, 1x | 2 | 3,438 | 10 → 2 | 55.99 → 13.28 | 7.75 → 7.62 | 0 → 0 |
| Cold takeoff, 2x | 2 | 3,438 | 9 → 3 | 86.17 → 32.66 | 10.74 → 13.73 | 2 → 1 |
| Cached replay, 1x | 2 | 3,438 | 5 → 2 | 34.98 → 16.51 | 8.06 → 8.33 | 0 → 0 |

### Without Chrome tracing

| Route | Runs per build | Intervals per build | P99 ms | P99.9 ms | Longest ms | >25 ms | >33.33 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Local flight, 1x | 4 | 8,636 | 18.60 → 18.60 | 22.60 → 24.20 | 26 → 29.90 | 2 → 6 | 0 → 0 |
| Local flight, 2x | 4 | 8,636 | 20.40 → 19.70 | 28.10 → 26.20 | 33.50 → 36.20 | 18 → 12 | 1 → 2 |
| Cold takeoff, 1x | 2 | 3,438 | 18.60 → 18.60 | 18.80 → 18.80 | 21.50 → 22 | 0 → 0 | 0 → 0 |
| Cold takeoff, 2x | 2 | 3,438 | 19.50 → 19.10 | 24.20 → 22.90 | 29.40 → 26.70 | 2 → 1 | 0 → 0 |
| Street, 2x | 2 | 2,098 | 19 → 18.80 | 23.30 → 23.60 | 29.30 → 26.60 | 2 → 2 | 0 → 0 |

### With Chrome tracing

| Route | Runs per build | Intervals per build | P99 ms | P99.9 ms | Longest ms | >25 ms | >33.33 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Local flight, 1x | 4 | 8,636 | 18.60 → 18.60 | 21.90 → 25.10 | 25.90 → 30.70 | 1 → 9 | 0 → 0 |
| Local flight, 2x | 4 | 8,636 | 20.70 → 19.80 | 28 → 27.80 | 39.50 → 41.30 | 13 → 12 | 5 → 2 |
| Continuous flight, 1x | 2 | 12,958 | 18.60 → 18.60 | 22.30 → 19.80 | 26.20 → 25.80 | 5 → 3 | 0 → 0 |
| Cold takeoff, 1x | 2 | 3,438 | 17.80 → 18.50 | 19.80 → 18.70 | 21.30 → 21.10 | 0 → 0 | 0 → 0 |
| Cold takeoff, 2x | 2 | 3,438 | 20.70 → 18.50 | 24.60 → 22.20 | 38.50 → 27.50 | 2 → 1 | 1 → 0 |
| Cached replay, 1x | 2 | 3,438 | 18.60 → 18.60 | 19.20 → 18.80 | 21.40 → 21.20 | 0 → 0 | 0 → 0 |

### Variation across flights

The entries in each cell follow measurement order within a build. All four flights at each setting had the same center-change sequence and final pose. The distribution separates recurring effects from one exceptional pause.

| CPU | Build | Major events per flight | Major pause ms per flight | Longest gap ms per flight | Gaps >25 ms per flight |
| --- | --- | --- | --- | --- | --- |
| 1x | Reference | 6, 5, 4, 4 | 44.57, 43.19, 33.57, 36.43 | 24.20, 21.90, 25.90, 24.10 | 0, 0, 1, 0 |
| 1x | Updated | 3, 4, 3, 3 | 26.29, 33.28, 27.24, 23.18 | 24, 20.30, 30.70, 22.60 | 0, 0, 9, 0 |
| 2x | Reference | 5, 4, 5, 4 | 73.69, 63.93, 74.30, 65.44 | 34.20, 34.30, 39.50, 33.60 | 2, 4, 5, 2 |
| 2x | Updated | 3, 3, 3, 3 | 39.71, 54.19, 48.44, 50.54 | 29.80, 34.10, 29.80, 41.30 | 3, 3, 3, 3 |

### How other work affected the results

Seven of the 15 initial four-launch blocks exceeded the CPU limit or
failed the cadence check. All seven passed on their first whole-block
repeat. The 28 superseded launches remain in the data package.
Including them changes the workload mix. Reported counts in each row
cover equal numbers of intervals per build.

| Normal-speed traced sample | Intervals per build | Major events | Total major ms | Gaps over 25 ms | With major GC |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial order | 28,470 | 59 → 39 | 519.26 → 336.51 | 104 → 79 | 9 → 2 |
| First qualifying blocks | 28,470 | 61 → 38 | 490.03 → 319.67 | 6 → 12 | 6 → 2 |
| All launches including repeats | 48,304 | 101 → 64 | 851.53 → 546.19 | 109 → 82 | 14 → 4 |

In the selected short flights, all nine updated long gaps at normal
speed came from one run. None overlapped either type of main-thread
GC. Six landed within the same two-second bucket at 48.8% host CPU.
The animation callbacks there used at most 11 ms each. All six untraced
long gaps also occurred in one run. The reverse-order untraced check
recorded none for the update. Tracing changes the workload and the
untraced samples cannot attribute a gap to GC.

The first continuous-flight block also showed two unusual stalls. In
one 56.6 ms interval, the captured main-thread event ranges covered
only 5.28 ms. The trace cannot attribute the rest. A second interval
of 48.7 ms included 37.07 ms elapsed and 17.53 ms of thread CPU around
an IndexedDB completion callback and its microtasks. Neither interval
contained main-thread GC. In the repeated block the longest updated
completion callback was 2.62 ms. These traces cannot identify another
application or separate browser scheduling from all GPU and OS delays.

### Additional flights with a quieter start

I then required at most 15% total CPU before each launch, without
replacing runs based on what happened during movement. These 16 flights
are separate from both the primary and superseded blocks. All passed
the cadence check. The local flights repeated the 907.2 m route.
In a separate release test, the player took off in a fresh offline
profile and held W and left Control at altitude for 3,600 callbacks.
The measured horizontal distances ranged from 1,515.78 to 1,519.57 m
after accounting for the 2,048 m wrap. The release used the game's
clock and offline terrain generator. All runs used normal CPU speed.

Each row covers two flights per build. No interval exceeded 25 ms in
either version in this check.

| Route | Trace | Major events | Total major ms | Longest major ms | P99.9 interval ms | Longest interval ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Local | On | 10 → 5 | 77.21 → 42.91 | 9.16 → 10.73 | 22.30 → 19.00 | 23.90 → 24.10 |
| Local | Off | — | — | — | 21.80 → 19.60 | 24.40 → 22.30 |
| Release | On | 24 → 15 | 143.33 → 104.72 | 7.52 → 8.61 | 20.20 → 19.00 | 22.90 → 22.20 |
| Release | Off | — | — | — | 19.20 → 19.00 | 21.50 → 23.60 |

The release test reduced major collection frequency even while loading
real offline zones, but its worst individual collection grew by 1.09 ms.
With zero long intervals on both builds this check cannot demonstrate
a lower hitch rate. These observations come from one Mac. They cannot
establish behavior on other GPUs or in a multiplayer session.

### Other changes tested separately

I compared three additional changes against the update on the 2× local
flight, running each twice in opposite order. One stored visibility trees
and micro-mesh data in fewer allocations. Another limited idle processing
to one completed generation result per slice. I also tested both together.
All variants ended each flight with an empty stream queue.

| Version | Major events | Total major ms | Longest major ms | Gaps over 25 ms | Mean pending chunks |
| --- | ---: | ---: | ---: | ---: | ---: |
| Update | 6 | 96.98 | 18.28 | 4 | 4.65 |
| Packed visibility trees and micro meshes | 8 | 121.02 | 16.79 | 9 | 4.49 |
| Limited idle processing | 7 | 108.26 | 18.56 | 12 | 6.58 |
| Both | 7 | 110.17 | 19.49 | 9 | 6.33 |

Packing lowered the single largest major pause but increased total
collection time. Limiting idle work also left more chunks waiting.
The limited-work runs had higher host activity. These short experiments
did not provide enough evidence to include either extra change.

## Reproduction

This run used a three-hour cooldown and discarded all earlier timing
samples. The first new check started at 21:51 UTC on 28 December 2026.
The reference is commit `66fca501441161f4b05ed6c3b1f4a6c610179215`.
I verified all 464 archived source files under `client/src` and
`engine/src` against that commit and rebuilt both versions using the same
local dependencies and companion assets. The updated build is the one in
the accompanying patch. All runs used the same 10-core Apple M1 Pro,
macOS 26.5.1, Chrome 159.0.8154.113, Metal WebGPU and a 2560 × 1440
drawing buffer at device pixel ratio 2. Both builds used the desktop Ultra
preset with shadows, the full terrain window and the same LOD settings.

Each timed run used a fresh headless Chrome instance. I sampled total
CPU activity for 3.5 seconds before each launch and retried above 25%.
This limits initial contention. It cannot rule out other processes
becoming active during a flight. I ran browsers serially, with no builds,
test suites or heap snapshots running alongside the timing samples.

After a street run reached 89.2% total CPU activity, I added a check
for competing work during movement. I applied it to every block, including
the earlier ones. I repeated a whole matched block when any complete
two-second sample reached 65% host CPU or the callback cadence failed
the check below. The first complete block to pass supplies the primary
comparison. This rule uses host activity, cadence and collection order.
The analysis retains every interval in a qualifying block. Total CPU includes the game itself. Conditioning on it can bias
the result, so the data package includes all superseded blocks.

The initial 48 launches were extended with a four-launch continuous
flight check. After the first untraced normal-speed flight block showed
six long intervals on a single updated run, I also added reverse-order
blocks for both untraced flight speeds. The first observations remain
in the comparison. The extended tests were exploratory.

### Movement and timing

- **Warmed local flight.** Start in Copper Metropolis at (8200, 185, 1032)
  with pitch −0.45 and yaw −π/4. Wait for all 128 zones, 325 active chunks
  and 135 quiet frames. Fly diagonally at sprint speed for 2,160 frames,
  covering 907.2 m and 40 changes of chunk center. The simulation gets
  1/60 s per frame. The intervals between calls to the game loop use the
  real clock. The fixed simulation step preserves the route when a frame
  is late. This run includes prefetch, lighting, the HUD, distant terrain
  refinement and the normal terrain workers. The local `dev_lod=world`
  fixture repeats a distant template across the 128 zones. It exercises
  the loader and renderer with deterministic coverage. The release
  scenarios use the separate offline generator and on-disk cache.
- **Continuous flight.** Keep flying for 6,480 frames on the same route
  at normal CPU speed, including one crossing of the torus seam. Compare
  three consecutive 2,160-frame windows within the same instance.
- **Cold offline release.** Use the distribution entry with an empty
  browser profile. After the Play button and pointer lock, tap Space twice,
  hold the second press for 90 frames and release it. Record 1,720 callbacks with
  Shift+W while local terrain is still being prepared. This follows the
  normal flight and landing logic. The ground control starts on the
  street and holds W for 1,050 callbacks. Production runs use real input
  and the game's own clock. Positions are sampled via the offline save.
- **Cached offline replay.** Run the same 1,720-frame route once in an
  empty temporary profile. Preserve its terrain snapshots and manifests,
  reset the saved test pose and reload. Time the second flight only.
- **Load.** The 1× runs use normal CPU speed. The 2× stress runs use
  Chrome's CPU slowdown after startup. They are useful for detecting
  collisions between work and collection. They do not predict performance
  on any particular slower device.

The measurements use callback start-to-start gaps. In the release this
is the first animation callback in each refresh. In the local run it is
the start of the game loop. The first callback supplies the time origin,
so each run contributes one fewer interval than frames. I checked
medians in successive 80-interval blocks against a 60 Hz cadence with
15% tolerance. A long interval exceeds 25 ms, or 1.5 refresh periods.
Percentiles pool all intervals in the group and use the zero-based
element at floor(p × count). These intervals can expose a missed update
even when median FPS is capped. They cannot establish physical display
presentation time or GPU execution time.

The traced runs match Chrome's `MajorGC` and `MinorGC` complete events
to the process and main thread containing the movement markers. The
events are counted from the first callback start up to the last callback
start. I aligned marker clocks to the recorded starts and checked that
their origin spread was at most 0.5 ms. Nested V8 phases are excluded to
avoid counting the same pause twice. An overlap means actual event time
fell inside the interval. It does not establish that GC caused the entire
gap. No timed run requested a collection. Worker memory, GPU allocations
and immutable Blob storage are outside the main-thread JS heap counters.

## Checks outside timing runs

### Repeated returns and retained storage

I flew 126 m out and back six times, crossing 12 center boundaries per trip,
waiting for queues to settle before forcing collection at each checkpoint.
The main isolate returned to 13,334 mesh parts and 247 render meshes on
each visit. MiB here means 1,048,576 bytes. These figures exclude the
storage costs outside that isolate. They cannot be used as total
application memory.

| Post-collection observation | Reference | Updated |
| --- | ---: | ---: |
| JS heap after trip 1, MiB | 92.61 | 74.17 |
| JS heap after trip 6, MiB | 93.25 | 74.71 |
| Backing storage after trip 1, MiB | 616.12 | 272.76 |
| Backing storage after trip 6, MiB | 618.89 | 272.60 |

The cache remained below its configured limit, with 3,411 results
using 2.49 MiB in both builds after the final trip. The updated backing
storage ranged from 272.45 to 272.76 MiB across the six returns. These
short runs do not establish long-session stability.

### Worker traffic and sampled allocation

On a separate warmed flight, the main thread received 925 generation
results per build. Their cumulative backing storage fell from 537.68
to 231.70 MiB. This measures storage carried by messages, including
reused buffers, and does not count physical allocations. Chrome's
allocation sampler estimated 606.73 → 559.63 MiB across the flight.
The estimate for bent ray queries fell from 50.21 to 22.61 MiB.
The profile covers a single flight per build and has sampling error.

### Geometry, collisions and handoff

Both fixed-step routes matched across 972 poses per build. The straight
flight settled with 325 active chunks, 1,237,058 standard triangles and
528,928 micro collision cells. The reversal settled with 325 active chunks,
1,293,080 standard triangles and 631,880 micro collision cells. Attribute,
index and cell checksums matched. Each route's rendered micro triangles
matched its source triangles and no pending mesh builds or detached
collision cells remained.

I hashed the bytes of every packed distant mesh, keyed by origin, tile,
count and name and sorted independently of page allocation. All 128 zones
matched on both worlds. Copper Metropolis had 2,534 records and 1,965,968
faces. Aether Archipelago had 2,394 records and 1,484,500 faces. There
were no visible source meshes missing from the storage check.

### Image checks

The comparison locked the camera and handoff clock at 12 poses per
world, including a diagonal crossing and a return. Positions, near
membership, the 74 handoff changes and picking results agreed.
For each color channel I compared the observed ranges across four
captures per build in Copper Metropolis and two in Aether Archipelago.

Some pixels differed beyond the observed repeat variation. At most
595 of 3,686,400 pixels in a Copper Metropolis frame had a non-overlapping
channel range. Up to 224 differed by more than 8 levels on a 0–255 scale.
The largest connected group above that threshold was 33 pixels.
In Aether Archipelago the respective counts were 11 and zero. Same-build
captures also varied at the last handoff. The exact geometry tests
do not guarantee identical pixels.

I repeated Copper Metropolis with an additional full-scene capture
from each build. Across five repetitions, at most 36 pixels in a frame
had disjoint ranges and 12 differed by more than 8 levels. The extra
observations expanded the measured range of within-build variation.
In a separate check hiding the distant voxel group, the initial view
matched exactly. During the handoff one frame differed at 10,688 pixels,
14 by more than 8 levels. These checks show small differences without
isolating their source. All timed flights retained the full draw groups.

### Regression checks

The engine passed 920 tests, the client passed 1,917 tests and the
browser suite passed seven tests. Both production builds, type checks
and the offline ZIP smoke test passed. The archive reached gameplay through the production entry on Ultra at
2560 × 1440. All 50 archived files matched the release build used in
testing. An independent replay of the street group from the packaged
tools rebuilt both versions and regenerated the expected measurements
and summaries. Those tool checks remain outside the reported sample.

### Offline data movement

The offline diagnostic followed the production input path. Both builds
received 372 generated chunks in each measured movement. The second
flight started with 419 saved snapshots in 69 zones on the reference
and 421 in 70 zones on the update. Different completion times change
the number of cache reads and writes. The table reports message volume,
including repeated references. Do not add these columns to estimate
physical memory.

| Data received by the page, MiB | Cold reference | Cold updated | Replay reference | Replay updated |
| --- | ---: | ---: | ---: | ---: |
| Chunk generation buffers | 218.43 | 94.84 | 218.43 | 94.80 |
| Snapshot worker buffers | 477.44 | 28.16 | 356.56 | 24.14 |
| Snapshot worker Blob ranges | 0 | 271.45 | 0 | 228.32 |

In a separate reload test both versions saved 22 zones before the
reload. Neither regenerated a previously cached key in the next cycle.
Both issued 22 cache decode requests. For the first manifest zone I
checked all six stored levels against their expected byte length, sample
size and SHA-256 digest before and after reload. Both runs finished
without a page error or failed asset request.

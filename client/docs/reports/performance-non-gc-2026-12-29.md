# Ultra terrain hitches during movement, December 29, 2026

Moving into new terrain became cheaper, especially on the development
build. On diagonal flights of about 910 m with 2.5× CPU slowdown,
development callbacks over 16.67 ms fell from 1,029 to 522 and packaged
callbacks from 300 to 164. Both counts exclude intervals with any observed
main-thread garbage collection (GC) activity. All six adjacent pairs
on each route improved on that callback measure. The P99.9 gap also
fell in all six pairs on both routes. The count of gaps above 25 ms
fell in five development pairs and four offline pairs. One pair on
each route got worse, and one offline pair tied.

At native speed neither build had a gap above 25 ms on the straight
flights. The evidence there is more headroom in the game loop. It cannot
establish a lower rate of visible stalls on this hardware.

## Straight flights

Each arrow goes from `d088d42` to the candidate. Each run covers 2,160
frames. Callback times measure work inside the game loop. Gaps measure
time between consecutive callback starts. Both use milliseconds. The
last column includes every complete interval, even when GC overlaps it.

| Route | Runs per build | Non-GC intervals | Callback P99 | Callback P99.9 | Callbacks > 16.67 ms | Gaps > 25 ms | All gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Development, native | 4 | 8,440 → 8,452 | 7.4 → 6.9 | 9.0 → 8.1 | 0 → 0 | 0 → 0 | 0 → 0 |
| Offline, native | 6 | 12,651 → 12,661 | 6.5 → 6.3 | 8.0 → 7.6 | 0 → 0 | 0 → 0 | 0 → 0 |
| Development, 2.5× | 6 | 12,499 → 12,520 | 21.5 → 19.1 | 26.1 → 23.8 | 1,029 → 522 | 75 → 18 | 102 → 44 |
| Offline, 2.5× | 6 | 12,509 → 12,511 | 18.1 → 17.0 | 22.0 → 20.6 | 300 → 164 | 8 → 3 | 27 → 21 |

One busy baseline development run contributed 55 of the 75 long
non-GC gaps. Matching for host utilization, refresh cadence and marker
stability leaves three pairs on each slowed route. The improvement is
smaller in absolute counts and consistent across both routes. Rare events
remain sensitive to scheduling.

| Matched 2.5× flights | Mean host CPU | Non-GC intervals | Callback P99 | Callbacks > 16.67 ms | Gaps > 25 ms | All gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Development | 25.5% → 26.7% | 6,251 → 6,261 | 19.9 → 18.2 | 422 → 191 | 9 → 4 | 21 → 17 |
| Offline | 42.2% → 40.5% | 6,253 → 6,261 | 18.3 → 16.7 | 162 → 69 | 6 → 1 | 16 → 10 |

## What happened after a crossing

On the slowed development route, none of the baseline's 75 non-GC
gaps over 25 ms started in the callback that changed the stream center.
**74 began in the next 32 callbacks**, roughly the first half second of
travel. Of the 75, 68 overlapped a new distant command recording, and
54 overlapped recordings of all three layers. In the candidate, 17 of
18 long gaps still overlapped a distant recording, including six with all
three layers. These are associations. They do not prove that time spent
recording alone caused the delay.

On the three host-matched pairs, all nine baseline and four candidate
non-GC long gaps fell within those first 32 callbacks. Within that window
the share of callbacks over 16.67 ms went from 380 of 3,697 (10.3%) to
180 of 3,693 (4.9%). This window was chosen after inspecting the trace.

The following counters include all 12,954 complete intervals per build
on that route. A recording counts once per layer per interval. The camera
and simulation follow the same path. Both builds kept 325 active chunks
and ended each flight with an empty near streaming queue.

| Work on the slowed development route | Baseline | Candidate |
| --- | ---: | ---: |
| Standard terrain recording | 8,213 | 2,580 |
| Micro terrain recording | 10,061 | 7,172 |
| Distant terrain recording | 1,569 | 1,557 |
| All three recorded together | 750 | 152 |
| Peak position block tests per callback | 42,645 | 8,261 |
| Callbacks with over 12,000 position tests | 310 | 0 |
| Position tests over all six runs | 7,622,910 | 7,396,577 |

Across a full flight, the renderer still performs most
of the position tests and records the distant terrain about as often.
It distributes the tests over more frames and records near terrain much
less often on those same frames.

## Why several costs landed on one frame

A diagonal crossing brings in two strips of chunks at once. In the
baseline, a change behind the main camera could invalidate the color
commands while a new near strip first needed its material bindings.
A change in the distant visibility map could require a third recording on
that same frame. A separate flight with counters showed how the work
moved. Each column covers 2,160 callbacks, with 40 paired crossings.

| Standard terrain color pass | Baseline | Candidate |
| --- | ---: | ---: |
| Recordings with the same list as the preceding draw | 469 | 1 |
| New render objects during preparation | 1,631 | 2,945 |
| New render objects on demand | 1,033 | 4 |
| New render objects in total | 2,664 | 2,949 |
| Peak per callback including preparation | 30 | 3 |

The candidate creates **more** render objects overall. It prepares both
material variants even for some chunks that stay out of view. In exchange,
the first visible draw seldom needs a new render object. An earlier run
with just the total counters showed 2,664 → 2,950 objects and the same
peak change. On the micro terrain pass, recordings with an unchanged
list fell from 371 to 78 in the repeat. These checks ran separately from
the timed comparisons.

The full slowed flights provide a check on the cost of that extra
preparation. Development saw 22 → 23 direct major collections covering
358 → 369 ms. Offline saw 24 → 23 covering 333 → 337 ms. Long intervals
overlapping *any* observed GC activity went from 27 to 26 in development
and 19 to 18 offline. These runs give no clear evidence of lower GC cost.
Of the 21 remaining long offline intervals, 18 overlapped GC.

### Work shared across frames

- The distant terrain arena keeps a separate torus displacement bound for
  the previous camera query. A fresh motion query renews its own bound.
  This prevents smooth travel from periodically exhausting the original
  allowance for the whole scene. Leaving the previous guard immediately
  expires the old selections.
- Fast flight can use up to eight CPU slices while the camera stays inside
  the reuse guard. The scheduler weights recently visible blocks and visits
  separated parts of the draw list to distribute dense neighborhoods.
  Publishing the GPU map retains the existing draw order. Page-local
  counters replace per-frame maps and a set of active draws.
- A previous draw in the same distant tile already depends on older
  neighbors. The sorter links only newer neighbors and that predecessor.
  This bounds its reverse edges to nine children per source, including
  across both seams. Untagged and invalid tiles act as ordering barriers.
- The near and micro color passes reconcile the middle of the existing
  0–4 m culling margin three frames apart. Actual frustum intersections
  still enter immediately. The shadow caster distance stays unchanged.
- For Three r183 the same camera can replay a recording across consecutive
  changes hidden from its color pass. A visible change or a change of
  rendering context forces normal recording. The optimization requires
  the installed projection filter. Replay still refreshes uniforms.
- The initial hidden strip uses the selected distant terrain setting before
  the first shader uniform update. Each frame can prepare one new masked
  binding and the preceding chunk's opaque binding. Removal cancels
  either pending stage. Local and remote LOD polls queue only the zones
  that need an installation.

These changes leave the original world data, material variants, transition
timing and target LOD settings in place. Teleports, large turns and changes
to visible content can still require immediate work.

## Controls without tracing

The control launches keep every interval, so these numbers also include
collection and background work. On the slowed development route callback
P99.9 improved from 23.8 to 20.3 ms while gap P99.9 rose from 27.0 to
30.0 ms. In the slowed offline runs, the longest interval rose from
31.2 to 36.0 ms. The 36.0 ms sample came from a launch where whole-machine
CPU utilization reached 83.3%. We cannot assign the delay to another
process from that reading.

| Route | Intervals per build | Callback P99 | Callbacks > 16.67 ms | Gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: |
| Development, native | 4,318 | 7.5 → 6.9 | 0 → 0 | 0 → 0 |
| Offline, native | 4,318 | 6.6 → 6.1 | 0 → 0 | 0 → 0 |
| Development, 2.5× | 4,318 | 19.4 → 17.9 | 220 → 102 | 11 → 9 |
| Offline, 2.5× | 8,636 | 17.4 → 16.9 | 135 → 102 | 14 → 13 |

## Other movement

The first three numerical measures below exclude intervals with detected
GC activity. The last column keeps all intervals. Each run includes
1,440 frames for turns, 2,160 for the seam, 1,800 for level flight or
1,050 for walking. The walking route follows the same street for about
88 m with the player at ground level.

| Route | Callback P99 | Callbacks > 16.67 ms | Gaps > 25 ms | All gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: |
| Development, turns at native speed | 8.2 → 8.0 | 0 → 0 | 0 → 0 | 0 → 0 |
| Development, turns at 2× | 17.1 → 17.0 | 38 → 36 | 1 → 0 | 4 → 4 |
| Development, seam at 2.5× | 19.1 → 17.7 | 324 → 156 | 16 → 2 | 36 → 16 |
| Offline, level flight at 2.5× | 14.1 → 13.1 | 8 → 4 | 0 → 0 | 3 → 1 |
| Offline, walk at native speed | 6.3 → 6.4 | 0 → 0 | 0 → 0 | 0 → 0 |
| Offline, walk at 2.5× | 17.0 → 16.8 | 54 → 43 | 0 → 1 | 5 → 7 |

The seam result depends on a busy launch that contributed 15 of the
baseline's 16 long gaps. The two matched pairs had **one → two** long
gaps and 134 → 68 over-budget callbacks. The two candidate delays occurred
well after wrapping, when both the micro and distant layers recorded.
All eight launches began with two speculative chunks outside the 64 MiB
near cache budget and all 325 active chunks ready.

The slowed walking route still had a 27 ms interval with a 23 ms callback
and about 2.1 ms of idle work. Reversing launch order did not reproduce
it. There is no clear reduction in the frequency of hitches while walking.

### Two other worlds

Eight additional launches used the built-in `flight` route, two per
world and build, with 1,440 frames and 2.5× CPU slowdown. The camera
turns in place for a quarter of the route and then flies 384 m while
climbing. Aether started at a pitch of 0.2 radians and Nature at −0.58.
These results use the same task filter as the development comparisons.

| World | Non-GC intervals | Callback median | Callback P99 | Callbacks > 16.67 ms | Gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Aether Archipelago | 2,809 → 2,821 | 6.8 → 7.2 | 16.1 → 15.9 | 20 → 15 | 1 → 0 |
| Nature | 2,825 → 2,848 | 6.9 → 7.3 | 12.6 → 12.5 | 1 → 0 | 0 → 0 |

The median rose by 0.4 ms in each world, while P99 changed by at most
0.2 ms. These shorter flights show little evidence of a general speedup.

## Does the saving carry through to submitted work?

In a separate native-speed BAAB flight, each callback asked the WebGPU
queue for a completion signal after submission. The loop kept running
without waiting for that promise. There were 4,320 signals per build.
Elapsed time from callback start to the JavaScript notification includes
CPU work, queue latency, GPU work and delivery of the promise. It does
not measure display presentation.

| Completion notification | Baseline | Candidate |
| --- | ---: | ---: |
| Median (ms) | 12.4 | 12.1 |
| P95 (ms) | 21.4 | 19.9 |
| P99 (ms) | 23.6 | 22.9 |
| Maximum (ms) | 31.9 | 37.0 |
| Above 16.67 ms | 614 | 313 |
| Above 25 ms | 14 | 8 |

An independent offscreen test submitted eight frames per batch and waited
for the queue to finish. This removes the display refresh ceiling. Each
build rendered 160 timed batches per camera mode with 2,100,198 resident
distant faces. Measured throughput was nearly unchanged. Stationary views
went from 257.2 to 258.8 completed frames/s and turning from 242.4 to
240.3. At the fixed view the candidate drew about 0.8% more triangles,
consistent with a different selection at the culling margin.

Live per-pass GPU timestamps were unreliable on this machine. Among
8,010 readbacks, 2,644 had an end timestamp before the corresponding
start. All were the second pass in an 11-pass frame. In two shorter
diagnostics, the suspect end value exactly matched the preceding
readback in all 408 failures, even with separate query sets. The failures
cluster on a specific workload. We therefore use the independent
completion measurements above and make no GPU speedup claim from the
remaining timestamps.

## Checks on the rendered terrain

We captured 12 fixed views on each build, repeated them in reverse build
order and compared the RGB channels at 2560 × 1440. The views include
a skyline, a look back, a 74-chunk handoff and the return crossing.
We sampled both transitions at 0, 200, 400 and 417 ms, plus 17 ms on the
outward crossing. Camera poses, active chunk counts, stream centers and
aimed hit positions agreed.

The first comparison differed at up to 366 pixels per image (0.010%).
Repeating the baseline alone gave the same maximum, including up to
120 pixels with a channel difference above 8 out of 255. The second
comparison across builds differed at up to 35 pixels and at most
3 out of 255 per channel. These are sampled views. They do not establish
pixel identity at every pose.

After 720 and 2,160 frames, counts and checksums agreed on active chunks,
standard geometry, individual micro meshes and published collision cells.
The longer run ended with 1,279,842 standard triangles, 540,980 collision
cells and 9,682 individual micro meshes. The micro triangles matched
between source meshes and the published batches in both builds (124,308
triangles). No collision partition lacked its mesh.

An independent check compared the ordered objects, geometry, materials,
material versions, geometry groups and render order each time the main
camera reused a color bundle. Across straight travel, abrupt reversals,
the world seam and moving turns, none of 7,062 candidate replays
changed that list. Of these, 2,296 skipped a version change that
affected only hidden content. The earlier check found no list changes
in 7,067 replays either.

The three-object peak on a straight flight is specific to that route.
Abrupt reversals exposed enough new terrain to create up to 18
standard render objects in one callback. Moving turns peaked at
9. The visible path still takes priority over speculative work.

## How the comparison works

The main comparison covers 100 fresh launches and 191,040 frames.
The first 64 launches were planned together. The other 36 add complete
blocks to improve host matching, check the seam result and cover walking
in both launch orders. All runs are included. The untraced controls
account for 43,200 frames. Block medians ranged from 16.4 to 17.6 ms.

The baseline is `d088d42`, which already includes the memory and GC
changes. The comparison uses hardware WebGPU in headless Chrome
159.0.8154.113 on an Apple M1 Pro. Both arms run Copper Metropolis
at 2560 × 1440, DPR 2 and Ultra. Resolution scale stays at 1. Shadows,
particles, the 12-chunk near radius, the 48 px² distant subdivision
threshold and the 512 MiB data and 256 MiB geometry budgets stay the
same. The test never waits on the GPU inside a measured frame.

- Each **offline** launch loads a fresh local release through loopback.
  All 50 baseline files match the previous release archive.
  A saved starting position and the same keyboard and mouse inputs start
  a diagonal flight with the camera looking down about 26°. The game
  advances on its own clock and can still be generating terrain. Callback
  work sums the page's animation callbacks with the same browser timestamp.
  Position checks cover acceleration and stopping as well as the sample.
  The starting flight height varied from 202.04 to 206.34 m with real inputs.
- The **development** fixture repeats terrain across 128 zones. Once
  the workers settle, the game loop advances by 1/60 s per animation
  callback while timing uses elapsed wall time. Starting at
  (8200, 185, 1032) and moving 0.42 m per step crosses 40 chunk boundaries
  on both axes together in 2,160 frames. This gives a repeatable 907.2 m
  route with 325 active chunks. Here the timer covers `game.animate`.
  Compare builds within a route because the two timers have different scope.

A block launches four fresh browsers in ABBA or BAAB order. A is the
baseline. The first two blocks on each primary route reverse the order
and run at different times. The controller waits for at most 18% mean
host CPU use over 3.5 seconds before launching each browser, rounded to a
whole percentage point. During motion it records whole-machine utilization
in two-second windows. This includes the browser itself. The host-matched
comparison pairs adjacent launches in a block when their mean utilization
differs by at most five percentage points, neither peaks above 60% and
every local median falls in 14.16–19.17 ms. For traced flights the
pair must also pass the clock check below. Matching can select for the
cost of the game itself. The full sample stays in the primary comparison.

One interval starts at callback *i* and ends at the start of *i + 1*.
It includes callback *i*, time between callbacks and scheduling delays.
There are 2,159 such intervals per straight run. We count gaps strictly
above 25 ms, about 1.5 refresh periods at 60 Hz. Local medians over
roughly 80 intervals check for changes in cadence. Callback times above
16.67 ms use the exact 1/60 s threshold. Percentiles use the nearest rank
over all qualifying intervals. A high percentile or a maximum can be
driven by one launch.

Frame starts use the median offset between page and trace clocks.
Seven of the 80 traced runs had an offset range of 0.5 ms or more due
to isolated markers. Their P99.9 absolute residuals were below 0.2 ms
and every local median was within 0.05 ms. We retained those runs in
the totals and excluded their pairs from the matched comparison.

The traced runs exclude an entire interval from the non-GC results
if any observed main-thread collection, incremental GC scope or recognized
native GC task overlaps it. Overlapping spans count once. No pause is
subtracted. Workers and the GPU can still affect these intervals.
A main-thread task can itself be preempted. The browser trace cannot prove
which task caused a missed display refresh. The independent runs without
tracing include all intervals. Slowing the CPU with Chrome's 2.5× setting
exposes limited headroom and does not simulate a particular lower-end GPU.

## Repeating the checks

For a short local check, run these from the workspace root on a quiet
machine with Chrome and hardware WebGPU. Give each launch its own output
file. Keep the quality preset, camera pitch and number of frames fixed
between builds.

```sh
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --cpu-rate 2 --out /tmp/crossings.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --cpu-rate 2 --tasks --out /tmp/tasks.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --completion --out /tmp/completion.json
```

This shorter fixture crosses both axes together 12 times. In the task
trace here, 932 of 959 complete intervals had no detected GC activity.
Of the 27 excluded intervals, 15 overlapped a minor or major collection.
The only interval over 25 ms overlapped GC activity. For another run
inspect `run.gc.withoutGCActivity` and `run.cadence.blockMedianMs`.
Match `samples[i].cpu` to the next sample's `gap` and `taskMs`.
`samples[i].completionMs` belongs to the submission from callback *i*
and can extend beyond the next callback.

The full comparison uses the longer routes and an independent capture
harness. Its measurement archive includes the launch plan, samples,
reduced trace intervals, host CPU measurements, checksums and the scripts
to recompute the tables. The development-only `--completion` flag was
added after the comparative runs. It uses the same asynchronous technique
as the separate live completion test. Both diagnostic flags are opt-in.

In a native-speed check of the new flag, all 960 requests completed.
Four notifications arrived after 25 ms, despite zero callback gaps over
25 ms. With both flags enabled and 2× CPU slowdown, the capture linked
960 notifications to the correct callbacks and classified 959 complete
intervals. A slow notification can reflect delivery after the browser
has already started another frame.

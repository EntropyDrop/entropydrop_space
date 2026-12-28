# Moving into new terrain on Ultra, December 28, 2026

I reproduced the hitch in a local world with no game server. A chunk could
be in the prefetch cache and still cost several milliseconds the first time
Three drew it. A second hitch about 400 ms later lined up with the end of
the terrain fade. A separate cold-start hitch depended on the view at spawn.

On the same offline descent, the worst callback fell from 26.8–27.4 to
9.4–10.8. With the CPU slowed down, intervals over 25 fell from 24 to
one across two runs. The largest remaining risks are garbage collection
and updates to the newly exposed edges of neighboring chunks.

The reference is `aa2823a`. The tests used hardware WebGPU on an Apple M1 Pro,
macOS 26.5.1, headless Chrome 159 and Three r183. Both builds used Ultra at
2560 × 1440, scale 1, shadows on, a 25 × 13 near window and the 48 px²
distant subdivision setting. All times below are milliseconds.

## What changed in the offline build

I built both offline clients in production mode. Each run used fresh browser
storage, the same Ultra settings, pointer lock and keyboard input. The start
position was saved at (8200, 185, 1032) with a diagonal heading. After
entering flight and climbing to about 205 m, I held W and left Shift to
descend into Copper Metropolis. The saved end position confirmed about
207 m of horizontal travel and a landing at 1 m. The offline client
generated the actual distant zones in the background.

| Build | Run | Callback p99 | Worst callback | Worst interval | Intervals over 25 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `aa2823a` | 1 | 9.5 | 27.4 | 27.8 | 1 |
| Local | 1 | 7.8 | 9.4 | 19.6 | 0 |
| Local | 2 | 7.7 | 10.8 | 20.5 | 0 |
| `aa2823a` | 2 | 9.2 | 26.8 | 27.1 | 2 |

The old peak fell at frame 157 and 159. Across frames 150 through 165,
both local runs stayed at or below 4.7. The longest interval in the
second reference run outside this window was 25.2 after a 4.6 callback.
Other work can delay a frame even when rendering finishes quickly.

The release tests grouped all JavaScript animation callbacks by browser
frame timestamp. Each row covers 1,050 frames with the first one excluded
to establish the interval. The median interval was 16.7 on both versions.
The first-entry gate opened in 9.6 s on the reference and 8.6 s locally
in these runs. Entry time depends on background generation and caches.

### Slower main thread

I repeated the same production route with Chrome's 2x CPU slowdown
enabled just before pressing the movement keys. The GPU stayed the same.

| Build | Run | Callback p99 | Worst callback | Callbacks over 16.67 | Worst interval | Intervals over 25 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `aa2823a` | 1 | 19.8 | 55.3 | 49 | 57.5 | 14 |
| Local | 1 | 15.5 | 21.5 | 5 | 28.0 | 1 |
| Local | 2 | 17.2 | 20.8 | 12 | 23.8 | 0 |
| `aa2823a` | 2 | 18.9 | 56.2 | 32 | 57.6 | 10 |

Across 2,098 measured intervals per build, the count above 25 went from
24 to 1. The number of callbacks exceeding a 60 Hz budget fell from 81
to 17. This leaves some missed budgets on a busy CPU. The 28.0 interval
followed a 10.8 callback. These timing counters alone cannot identify
what ran during the rest of that interval.

### Walking into new chunks

On a second production route I held W from (8070.5, 1, 1208), facing
toward decreasing Z. The character walked 88 to 88.5 m along the street.
Both the entry and final save had the same X and a height of 1 m.
The run kept the far terrain, ground collision and normal streaming.

| CPU | Build | Callback p99 | Worst callback | Worst interval | Intervals over 25 |
| --- | --- | ---: | ---: | ---: | ---: |
| Native | `aa2823a` | 8.7 / 8.6 | 11.4 / 11.7 | 19.1 / 18.9 | 0 / 0 |
| Native | Local | 7.0 / 6.8 | 9.6 / 9.4 | 20.7 / 21.1 | 0 / 0 |
| 2x slowdown | `aa2823a` | 16.7 | 22.6 | 29.5 | 6 |
| 2x slowdown | Local | 14.9 | 19.1 | 25.0 | 0 |

On this machine walking at native speed did not reproduce a long
interval over 25. Its worst interval was slightly higher in the two local
runs even though the callbacks got cheaper. In the slower pair the count
of callbacks over 16.67 dropped from 12 to 4. The interval threshold is
strictly greater than 25.

### Where the rest of a frame went

I recorded separate Chrome timelines on the slowed production route.
The reference had a 37.0 interval made up of a 10.4 game callback and
a subsequent 25.2 idle callback. The largest interval overall was 60.4,
with 59.2 in animation callbacks. Profiling can affect frame times, so
these runs are excluded from the comparisons above.

The reference trace contained 157 idle callbacks over 4, including five
over 12. Each local trace had five over 4. Their longest idle callbacks
took 5.6 and 6.8 respectively.

The two local timelines had zero and one interval over 25 respectively.
In that 25.5 interval, animation callbacks took 13.6 and a major garbage
collection began at 15.9, lasting 8.5. This explains a remaining source
of intermittent stalls. We cannot attribute the separate 28.0 interval
to the same cause without a trace.

I also sampled main-thread JavaScript allocations at 16 KiB intervals
in a separate 629-frame offline flight, including objects already
collected. Two runs per build covered 12 crossings each. The reference
averaged an estimated 773 MiB of allocation traffic and the local builds
averaged 456 MiB. Grouping stacks by their closest TypeScript function,
the portion under `MicroVoxelLayer` fell from about 275 to 87 MiB. These
are allocation estimates over the flight. They include library calls
and say little about memory still in use after it ends. They exclude
worker heaps and GPU memory.

## What caused the hitches

**First draw of a strip.** In a 972-frame Copper flight with method timers,
15 diagonal crossings brought in 37 chunks apiece. The reference callback
averaged 3.87 just before crossing, 10.52 on the crossing and 8.67 another
24 frames later. Even with custom culling, Three sorted new geometry by
bounding sphere. It scanned an average of 26.6 geometries on the crossing
frame for 2.22 ms. The terrain worker now computes the same local sphere
from the vertex positions before transfer during generation and remeshing.
On the local repeat, none of the 15 crossing frames scanned positions to
compute a sphere. Callback averages at the same offsets were 3.18, 4.68
and 6.07. The frame immediately following a crossing averaged 6.55,
up from 4.92 as the far update moved there.

**Isolating the near terrain.** I disabled distant terrain only in two
diagnostic routes. The original diagonal crossing still took 8.39 on
average, falling to 5.90 with the fixes. At street level I sprinted
across ten boundaries. The frame just before a crossing averaged 4.16
on both builds. The crossing itself changed from 10.15 to 5.47. In the
reference, 4.11 went to sphere scans alone. This isolates a near-terrain
cost that reducing the far draw distance would leave in place.

**Overlapping visibility work.** With distant terrain enabled, the diagonal
crossing started 74 fades at once. Near and distant command bundles both needed
recording. The new path binds the near variants at the original endpoint,
then expands far visibility before the first mixed sample. At the other end,
the last mixed list can sample the final mask for one extra draw. Expansions
and instant changes still invalidate visibility immediately. The 400 ms
clock keeps running. A pending far packet can wait one draw while near
bindings switch. Initial publication, source transfer and fast flight keep
their previous schedule.

**Work between draws.** Even a 3 ms idle budget cannot interrupt a single
long mesh operation. The reference rebuilt 555 sets of generated details
during that flight. The mean was 0.90, with 60 over 2 and one over 8. The
worker now indexes generated cells into the same immutable brick format
used by other generators. Mutable edits still use the edit and collision
journal. The main thread looks up neighboring partitions by column and
height and prepares material variants for published draws only. The same
555 rebuilds averaged 0.08 in the local repeat, with a maximum of 0.8.

**Cold material programs.** The original entry pass could miss the shared
far-buffer layout when the first offline zone was still being prepared.
In an instrumented 627-frame offline flight through Aether Archipelago
the main thread spent 22.7 drawing the distant face buffers in one frame,
including 21.9 preparing the node program. The maximum time in these draws
fell to 0.8 with the local version. The worst full callback went from
26.5 to 8.8. Both runs covered 146.3 m while distant zones were still
being generated.

At a high spawn the entry pass could also miss every visible masked micro
batch. On the descent into Copper, the first masked draw for chunk (526, 59) spent
23.6 ms building a node program in the reference trace. With only the far
layout warmed, that slow draw was still present. Adding a zero-area sample
of the actual detail material to the entry pass reduced the draw to 0.3
and 0.4 in two repeats. This moves compilation into the loading screen.

**First movement after standing still.** The visibility tree already
prepared a small turn in idle time. That selection can cover a first step
too. Its original camera, planes, local projection bound and short
translation limit stay together until every tile has moved to the wider
query. Going beyond the limit forces a fresh selection before drawing.

I repeated 13 frames of forward input and 71 frames at rest 12 times
under 2x CPU slowdown. The first visibility update after movement began
took 17.93 on average in the reference and 12.48 locally. Its worst
callback dropped from 29.2 to 20.5. Reusing the selection avoided about
43,700 block position tests on that update. Taking the worst callback
across the update and five following frames, the mean went from 18.56
to 13.07. Two of those 12 local windows still exceeded 16.67.

## When all 325 near chunks were ready

I sampled the full entry readiness check on each frame in separate
controller runs. This check includes dirty geometry, micro mesh jobs and
pending publications. Its timing overhead stays out of the speed tables.

On a 15-crossing flight, the median time to empty the procedural detail
queue dropped from 183 to 50. At frame 24 after each crossing, an average
of 319.9 chunks were ready in the reference and 324.1 locally. A chunk
can become busy again when old neighbors leave. The fade actually ended
on frame 24 or 25. At that exact draw the counts averaged 319.7 and
317.6 respectively.

To count this second wave, I timed how long it took for all 325 chunks to
stay ready through the next crossing. The reference reached that state
in 14 of 15 windows with a median of 592 among those 14. The local
version reached it in all 15 with a median of 517. At street level with
sprint held, both versions finished before the next boundary in all ten
windows. The median fell from 725 to 608 and the maximum from 1,017 to
819. Some mesh work still finishes after the 400 ms fade. These counters
describe readiness. A pending job may only affect an edge outside the
camera view.

I instrumented removal separately to trace the second wave. The 15
diagonal crossings removed 443 chunks with generated detail on each
build. The reference added 92,690 dirty partition keys during removal,
including 1,936 in active neighbors. Only 493 of those neighboring
partitions contained cells. The local build added 17,751 keys and
scheduled the same 493 occupied neighbors. Their median scheduling
time moved from 467 to 417 ms after crossing. Earlier cleanup means the
readiness counter can dip sooner. The outgoing chunk no longer covers
its neighbor's faces, so removing all boundary updates could leave holes.

## Crossing both chunk axes together

I ran eight controlled flights in separate browsers. Each build and CPU
setting has 1,920 frames, including 24 diagonal crossings. I reversed the
order in the second pair at each speed. All eight runs crossed on the
same frame indices and had 74 active fades on every crossing. All ended
with zero pending near chunks, active fades and pending visibility refreshes.

| CPU | Build | Mean two-frame peak | Worst two-frame peak | Mean peak within 650 ms | Callback p99 | Callbacks over 16.67 | Intervals over 25 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Native | `aa2823a` | 10.56 | 12.9 | 10.56 | 9.8 | 0 | 0 |
| Native | Local | 6.67 | 8.8 | 7.53 | 7.6 | 0 | 0 |
| 2x slowdown | `aa2823a` | 21.38 | 24.3 | 21.38 | 19.7 | 45 | 8 |
| 2x slowdown | Local | 13.12 | 16.5 | 15.43 | 15.7 | 10 | 0 |

I took the maximum callback time inside each window before averaging
across crossings. The 650 ms window includes the fade settling and work
in later frames. Around the end of each fade (300 to 500 ms) the average
peak changed from 8.05 to 6.90 at native speed and from 15.68 to 14.08
under slowdown. The highest individual peak in this narrower window rose
from 9.3 to 9.8 at native speed. Some work now falls on the following draw.

For example, aligning all 24 slowed crossings at frame zero gives a
reference mean of 21.38 at frame zero and 9.36 at frame one. The same
two local means are 9.32 and 13.12. At frames 24 and 25, the means
change from 15.53 and 9.47 to 9.95 and 13.39. Looking only at the frame
that changes chunk coordinates would overstate the gain.

The number of frames with more than 4 ms of streaming between callbacks
fell from 117 to 0 at native speed and from 396 to 2 at the slower speed.
These counts measure accumulated work across the interval. A browser can
run more than one idle callback in that time.

I then ran the local CLI directly with three worlds. Each flight covered
the same displacement. The longer Copper test took 60 seconds and moved
at roughly walking speed. None of the three runs had a callback over
16.67 or an interval over 25. All fades completed.

| World | Frames | Mean two-frame peak | Callback p99 | Worst callback | Worst interval |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper Metropolis | 3,600 | 7.03 | 6.9 | 10.1 | 19.9 |
| Aether Archipelago | 960 | 5.72 | 6.9 | 8.3 | 19.3 |
| Nature | 960 | 4.32 | 4.9 | 7.2 | 20.1 |

### Callback budget at higher refresh rates

I counted native-speed callbacks that took longer than 1/120 s on the
same 60 Hz test setup. The counts went from 39 to 13 on descent, from
27 to 6 on the street (2,098 callbacks per build on each route), and
from 48 to 7 on the controlled route (1,920 per build). These are CPU
budget checks. They cannot predict the frame rate on a 120 Hz display,
which also depends on GPU and presentation time.

### Offscreen queue completion

I also ran the existing offscreen benchmark twice per build at pitch
−0.5 in Copper, in reference, local, local, reference order. It submitted
eight frames per batch and waited for the GPU queue to finish. The values
below cover 120 timed batches per build for each view. GPU pass spans
come from a separate timestamp run with 240 samples per build per view.

| View | Build | Batch time per frame | Completed frames/s | Mean CPU submission | Mean GPU span |
| --- | --- | ---: | ---: | ---: | ---: |
| Still | `aa2823a` | 4.201 | 238.0 | 2.305 | 6.399 |
| Still | Local | 4.205 | 237.8 | 2.228 | 6.113 |
| Turning | `aa2823a` | 4.462 | 224.1 | 3.260 | 7.996 |
| Turning | Local | 4.258 | 234.9 | 3.020 | 7.667 |

Static throughput was effectively unchanged. Rotating the camera cost
slightly less in these runs. The workloads had the same 2,100,198 resident
faces and nearly identical triangle counts. The offscreen rate measures
throughput with overlapping work. It does not estimate displayed FPS.

### A less favorable GPU result

I tested a smaller 0.04 radian turn every 84 frames at the high Copper
spawn. In two live runs per build, the mean game callback changed from
2.95 to 2.82 and the maximum interval rose from 18.8 to 22.0. GPU timer
samples averaged 5.78 on the reference and 7.16 locally. The sampler
skipped frames while a previous readback was pending, collecting 1,504
and 1,474 samples respectively across 1,512 frames per build. Average
far face counts differed by less than 0.1%.

I repeated the offscreen test at this pose, using the same small change
in yaw every 84 frames. For the turning sequence, batch time per frame
fell from 3.74 to 3.61. The separately instrumented GPU span rose from
4.67 to 5.43. This repeat retained the offscreen test's moving shadow
caster. Both pairs showed a higher instrumented span during small turns,
even with slightly higher batch throughput. The runs did not control GPU
clock speed. This remains a performance risk for similar views, and the
CPU improvements do not establish a general GPU speedup.

To test the effect of measurement order, I ran four more browser sessions.
At each pose I timed one frame after a GPU readback and another after
seven additional submissions. I alternated which timer came first.
Each build contributed 240 samples per condition for the small turns.
The means after readback were 4.82 and 4.70 for reference and local.
For the eighth submitted frame they were 5.85 and 5.66. Both builds
had the same medians of 4.52 and 5.31 respectively. The earlier GPU
timing difference did not persist across these measurement schedules.

## Consistency checks

I compared direct and indexed detail installation with three seeds and 240
chunk samples from Copper and Aether, including both periodic seams. The 144
nonempty inputs contained 251,699 generated cells. The same block exclusion
rule kept 216,182 cells. Colors and materials matched after installation,
after 864 edits and after unloading. The test suite separately checks
collision, wrapped neighbor meshes, instant changes, fade reversals and
resource cleanup when a warm-up draw fails.

For each world I compared 12 pairs of 2560 × 1440 frames with a fixed
camera and clock. The views included the skyline, a turn, a crossing at
0, 17, 200, 400 and 417 ms, and a return across the same boundary. The
near chunk count and pick result matched in every pair. In Copper, at
most 31 of 3,686,400 pixels changed in one comparison, with an absolute
RGB channel difference of at most 4 out of 255. In Aether the limits were
49 pixels and 7 out of 255. These comparisons sample specific views.

The engine suite passed 888 tests, the client suite passed 1,911 and
the browser suite passed seven. Type checks and production bundle checks
passed for these changes. I extracted the offline archive and verified
entry and movement on a local static server with a fresh profile.

## Reproduce the controlled route

Run one foreground job at a time from the workspace root and choose a
fresh file name for each run.

```sh
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --out /tmp/copper-crossings.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.45 --motion crossings --frames 960 --cpu-rate 2 --out /tmp/copper-crossings-slow.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --batches 60 --steps 24 --out /tmp/copper-queue.json
```

The live fixture uses real near terrain and a repeated 128-zone far source.
It starts at (8200, 185, 1032), advances 192 m along +X and 192 m along −Z,
crosses both axes together 12 times and holds still for the final 60 frames.
The camera path is indexed by frame. Worker timing and the fade clock
continue to use elapsed time. Chrome's 2× CPU slowdown is a stress test
on the same GPU.

Use `run.crossings.peakCpu` to check the slower callback of each crossing
and its successor. `peakGap` uses the following two intervals. This catches
work shifted by a frame. `settlingPeakCpu` checks drops in the number of
active fades. One strip can settle in multiple groups. `background` totals
streaming time between callbacks. Stage timers can nest.

The callback clock measures main-thread work. The interval between starts
also includes scheduling, garbage collection and refresh pacing. Neither
gives the time a frame reached the display. See the
[Ultra motion report](performance-ultra-motion-2026-12-28.md) for the
independent GPU queue test.

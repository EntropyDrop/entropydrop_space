# Ultra terrain frame time, December 28, 2026

On the 384 m Copper flight, the 99th percentile of game callback work fell
from 14.3 to 9.7 ms. On the 120 m route with 2× CPU slowdown, intervals
above 25 ms fell from 108 to zero across 1,440 frames per build.
This comparison keeps Ultra settings fixed. More compilation happens at
entry and some work is spread across neighboring frames.

The comparison starts at `48c5de6`. Both builds use the same benchmark
code, hardware WebGPU in headless Chrome 159, Three r183 and an Apple M1 Pro
running macOS 26.5.1. A 1280 × 720 viewport at DPR 2 produces a 2560 × 1440
drawing buffer. The Ultra preset stays at scale 1 with cinematic lighting,
4096 px shadows, particles, a near terrain radius of 12 chunks and the same
48 px² distant subdivision threshold. The terrain data and geometry budgets
remain 512 and 256 MiB.

The table combines all measured live frames, including the one-minute
flight. The longer route therefore has more weight. The counts measure
time inside the game callback and intervals between callback starts.

| CPU speed | Frames per build | CPU > 8.33 ms | CPU > 16.67 ms | Interval > 25 ms | Maximum interval (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native | 9,360 | 732 → 88 | 2 → 0 | 2 → 0 | 29.7 → 22.4 |
| 2× slowdown | 2,880 | 1,583 → 1,364 | 428 → 62 | 111 → 0 | 49.0 → 23.4 |

## What changed

- Camera turns used to put most of a large visibility query on a single
  frame. The arena now starts early, budgets work by tile and block count,
  and stages selections before changing a live GPU map. Both the old and
  predicted views are checked against the actual camera every frame. A
  reversal, projection change or teleport can force an immediate rebuild.
- A settled camera tightens its selection over a few frames. Spare time
  prepares the next turn in the existing visibility tree. Short translations
  during turns can reuse distance and facing tests within the same guard.
- Tile-level coverage stamps include border neighbors. Replacing the mask or
  losing valid stamps forces revalidation. During an LOD fade, both packed
  generations keep their original records and use independent live dither
  intervals. Only active transitions and due cleanup need work each frame.
- The main camera can skip offscreen geometry while the shadow camera still
  draws the same local casters. The color test checks a bent chunk box against
  the same plane before and after the camera-local affine transform. If both
  bounds lie outside, so does the entire blend. Compilation temporarily
  includes hidden geometry and restores the camera and bundle state afterward.
- Lighting and sky uniforms update per view. The scene graph skips matrix
  propagation for fixed, shader-positioned terrain while their parent stays
  still. Dynamic objects retain their normal matrix updates.
- A strip of 13 prefetched chunks could become visible in the same frame.
  The near terrain bundle now prepares one material variant per main view,
  with priority for the masked fade. The opaque variant follows as the queue
  drains. This does not submit an extra draw. Eviction removes
  pending work for both materials.
- The surface snapshot worker now assembles streamed zone data. The reader
  checks the response limit as data arrives. The worker checks the exact
  length and digest before parsing. The offline fixture also avoids copying
  the same zone template through a second array and a synthetic response.
  Both sides of this comparison use that same improved fixture.

## Live game loop

Each run loads 128 offline zones, waits for near terrain and the worker to
settle, checks resident faces against the planned count and holds for three
seconds. The HUD and simulation stay active. The fixture repeats terrain
across the world. It does not include network latency or all the content of
a live multiplayer map.

The two travel routes rotate in place for the first quarter of the run.
They continue turning as they climb 24 m and move 120 m (cruise) or
384 m (flight). The turn route alternates 15 frames of rotation with
45 stationary frames. This exercises restarts and fast reversals up to 180°.
CPU slowdown uses Chrome emulation on the same GPU. It is a stress test and
does not identify the performance of a particular lower-end device. The
native Copper and Nature trials start at pitches of −0.5 and −0.58 radians.
Aether starts at 0.2 radians. CPU-throttled Copper runs also start at −0.5.

The six 720-frame routes used four fresh browser launches each. We ran the
original, optimized, optimized and original builds for the Copper cruise,
Aether and Nature. We reversed that order for the other three. Each pair of
runs contributes 1,440 frames per build. The 3,600-frame Copper flight
replays the same displacement at one fifth the speed, once per build,
optimized first. It is a separate check over roughly one minute.

Each cell gives the original value followed by the optimized value. CPU is
elapsed time inside the game callback, including simulation and submission.
LOD covers the nested distant terrain update. A gap is elapsed time between
callback starts. It can include idle time, scheduler delays and GPU back
pressure. It does not measure the compositor's presentation time. Percentiles
use all samples in each row, at zero-based index floor(0.99 × count).

| Route | Frames per build | CPU P99 (ms) | LOD P99 (ms) | CPU > 16.67 ms | Gap > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper flight | 1,440 | 14.3 → 9.7 | 7.5 → 3.4 | 1 → 0 | 1 → 0 |
| Aether flight | 1,440 | 9.7 → 7.2 | 6.6 → 3.3 | 0 → 0 | 0 → 0 |
| Nature flight | 1,440 | 8.5 → 6.7 | 4.7 → 2.8 | 0 → 0 | 0 → 0 |
| Copper turns, full cycle | 1,440 | 10.0 → 8.2 | 5.6 → 4.0 | 0 → 0 | 0 → 0 |
| Copper turns, rotating | 360 | 11.2 → 9.1 | 5.9 → 4.5 | 0 → 0 | 0 → 0 |
| Copper cruise, 2× CPU slowdown | 1,440 | 30.9 → 18.5 | 16.0 → 5.9 | 376 → 62 | 108 → 0 |
| Copper turns, full cycle, 2× | 1,440 | 19.3 → 13.5 | 9.4 → 6.6 | 52 → 0 | 3 → 0 |
| Copper turns, rotating, 2× | 360 | 23.4 → 14.8 | 11.4 → 7.1 | 52 → 0 | 1 → 0 |
| Copper extended flight | 3,600 | 11.0 → 7.8 | 4.4 → 2.5 | 1 → 0 | 1 → 0 |

The rotating subset covers 24 turns per build and is contained in the full
cycle. Its gap column measures intervals ending on a rotating frame. The
first such interval starts on the preceding stationary frame. The full-cycle
counts also include tightening and resuming from rest.

| Route | CPU mean (ms) | CPU P95 (ms) | CPU > 8.33 ms | Gap P99 (ms) | Draw calls per frame |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper flight | 6.36 → 5.31 | 11.6 → 8.2 | 319 → 57 | 18.6 → 18.6 | 373.8 → 298.8 |
| Aether flight | 4.08 → 3.57 | 8.2 → 6.0 | 61 → 0 | 18.6 → 18.6 | 108.4 → 80.3 |
| Nature flight | 4.20 → 3.72 | 7.3 → 5.4 | 18 → 1 | 18.5 → 18.6 | 243.8 → 179.9 |
| Copper turns, full cycle | 4.30 → 3.75 | 8.8 → 6.2 | 104 → 9 | 18.6 → 18.6 | 385.3 → 294.0 |
| Copper cruise, 2× CPU slowdown | 14.00 → 10.50 | 25.9 → 16.4 | 1,239 → 1,033 | 33.2 → 20.7 | 421.6 → 328.7 |
| Copper turns, full cycle, 2× | 8.03 → 6.51 | 16.2 → 10.9 | 344 → 331 | 20.3 → 18.6 | 383.4 → 293.2 |
| Copper extended flight | 5.41 → 4.36 | 8.8 → 6.5 | 230 → 21 | 18.6 → 18.7 | 387.8 → 311.9 |

## Where hitches changed

The normal Copper flight averaged about 60 callbacks per second in both
builds. The CPU P99 dropped by 4.6 ms and the number of frames exceeding
the 120 Hz CPU budget fell from 319 to 57. A callback fitting the budget
does not guarantee a presented frame at 120 Hz.

The first frame after a stop was particularly expensive in Copper. It
exceeded 8.33 ms on all 24 native turns before the change and on two after.
Mean CPU time on these frames fell from 9.93 to 6.72 ms. CPU P99 while
tightening visibility after motion, on frames 20–22 of each 60-frame
cycle, fell from 7.9 to 5.0 ms.

Under 2× CPU slowdown the original Copper cruise had 73 and 35 gaps over
25 ms. Neither optimized run had such a gap. CPU work still exceeded
16.67 ms on 54 frames in one optimized run and eight in the other. The
longest consecutive stretch over that budget decreased from 18 to five
frames across the two trials. Chrome's scheduler and background work vary
between trials.

Terrain ownership and worker deliveries advance in real time. All four
Copper flights started with 2,100,198 resident faces. They ended between
2,297,509 and 2,298,933 because the last packet can still be in flight
at the last pose. No new render pipeline was created during the measured
live frames. The compiler ran during entry.

The 2× turn test shows the cost of spreading work. During rotation alone,
mean CPU time fell from 11.89 to 9.97 ms. All 52 frames over 16.67 ms
disappeared in these runs. More rotating frames exceeded 8.33 ms, up from
253 to 302 of 360. This is a smoother distribution for a 60 Hz target,
with no evidence for a consistent 120 Hz under that slowdown. At native
speed, 104 rotating frames exceeded 8.33 ms before and nine after.

Across the four short native routes, 502 of 5,760 frames exceeded 8.33 ms
before and 67 after. The longest flight and both throttled routes are
excluded from this total. Nature's gap P99 rose slightly from 18.5 to
18.6 ms. Neither version had gaps over 25 ms on Nature.

## One-minute Copper flight

Both runs performed 171 visibility queries, reported 49,658,112 bytes of
terrain publication and finished with 2,295,417 resident faces. The
original published terrain on 94 frames and the optimized version on 101.
The slowest CPU frame in both runs was frame 1,406, counting from zero.

| Work at frame 1,406 | Original | Optimized |
| --- | ---: | ---: |
| Overall CPU (ms) | 17.8 | 9.9 |
| Distant terrain (ms) | 5.0 | 2.8 |
| Render submission (ms) | 10.1 | 5.1 |
| Draw calls | 585 | 487 |
| Published bytes | 688,768 | 876,192 |

The maximum callback interval fell from 25.3 to 18.9 ms, although the
interval P99 rose from 18.6 to 18.7 ms. Both runs averaged 60 callbacks
per second. The change in time spent doing work is much larger than the
change in callback rate.

Including this long flight, the native trials covered 9,360 frames per
build. The original exceeded 16.67 ms of CPU work twice and the optimized
version never did. The biggest change in long gaps was under CPU slowdown.
Across the two stress routes, there were 111 intervals over 25 ms before
and zero after. The maximum interval fell from 49.0 to 23.4 ms. These
observations apply to the measured routes on this machine.

## Updating lighting uniforms

An instrumented 540-frame Copper run isolated only the shared lighting and
glass uniforms. Calls to `GPUQueue.writeBuffer` averaged 296.1 and 26.2 per
frame. The corresponding backend draw counts were 274.0 and 274.4. The
instrumented run measures call counts only and is excluded from the tables.

## Preparing near terrain

In a separate instrumented comparison, a crossing into prefetched terrain
created 13 new masked render records on each of frames 288, 504 and 648.
The preparatory pass moved creation of those records to earlier frames.
With preparation, the three crossing frames created zero new masked records.
The probe counted 182 standard terrain records prepared one chunk ahead,
covering both variants for seven strips of 13 chunks. This redistributes
work and can prepare resources for chunks the player never reaches.

## Work between callbacks

Chrome tracing showed a 28.1 ms interval around frame 658 on Aether during
development. The previous game callback took about 4 ms. Two IndexedDB
completion events ran for 13.8 and 13.0 ms. Profiling the follow-up tasks
showed that a cache miss resumed the download path. It was spending time
copying the offline zone payload into a response and then joining response
chunks on the main thread.

| Aether diagnostic | First event (ms) | Second event (ms) | Longest callback interval (ms) |
| --- | ---: | ---: | ---: |
| Original reader and fixture | 13.82 | 13.03 | 28.1 |
| Worker assembly | 9.54 | 12.04 | 21.8 |
| Worker assembly and one owned fixture buffer | 1.67 | 1.89 | 21.9 |

These single-run diagnostics use the same renderer. Only the worker change
also applies to downloads in the shipping game. The second change removes a
cost specific to the local benchmark. Neither the trace nor the CPU profiler
was active during the live timing trials.

## Offscreen rendering

The offscreen test excludes the HUD, simulation and refresh scheduling.
Each timed phase had 16 warmup batches and 72 timed batches of eight frames.
The batch timer stopped after the WebGPU queue completed. We combined elapsed
time for both runs of each version, 1,152 frames per phase. In separate passes
we measured the time from the first GPU pass start to the last pass end
for 120 frames per run. GPU spans can include gaps between passes. The CPU
and GPU overlap during the throughput test.

| Scene | Completed frames/s | CPU P99 (ms) | GPU span mean (ms) | GPU span P99 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Copper, still | 236.5 → 242.5 | 4.20 → 3.40 | 6.93 → 5.72 | 13.30 → 8.72 |
| Copper, turn | 223.6 → 236.0 | 8.30 → 5.50 | 7.10 → 6.36 | 12.32 → 11.21 |
| Aether, still | 339.8 → 389.1 | 2.20 → 1.50 | 3.00 → 2.66 | 3.08 → 2.69 |
| Aether, turn | 334.4 → 380.3 | 5.10 → 2.60 | 3.09 → 2.71 | 3.28 → 2.82 |

Copper varied more between launches. Its original turn trials completed
231.8 and 216.0 frames/s. The optimized trials completed 242.9 and 229.5.
The improvement in pooled throughput is smaller than the variation across
the two original runs. These rates measure batched rendering throughput.
The separate GPU timestamp pass waits between frames, so its mean span
cannot be inverted to predict the batched rate.

The final phase moves the camera in twelve 16 m steps, waiting at each for
worker updates and any fades. Each build has 24 steps per map. The first
publication, ready and settled columns are median wall times per step.
Ready means the layer has no pending work. Settled includes the remaining
fade. CPU P99 uses the actual number of frames rendered during those waits.
This phase checks streaming latency independently of callback cadence.

| Map | Frames | CPU P99 (ms) | First publication (ms) | Ready (ms) | Settled (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper | 514 → 569 | 12.9 → 9.1 | 39.8 → 30.6 | 74.7 → 58.4 | 295.1 → 263.1 |
| Aether | 776 → 1,050 | 8.3 → 6.1 | 25.6 → 18.4 | 53.1 → 34.4 | 263.8 → 236.8 |

Independent browser runs captured a turn, a settled 192 m move and a still
view for each scene. Among the 12 before/after PNG pairs, at most
58 of 3,686,400 pixels differed. The maximum per-channel change
was 61 on an 8-bit scale. The largest mean absolute RGB channel
difference was 0.000156. In the 12 same-version pairs the corresponding
maxima were 90 pixels, 61 levels and 0.000220. Loading and rendering can
differ slightly between independent browser launches.
The controlled tests below compare visibility at the same instant.

For each pixel and RGB channel we also compared the range over the two
original loads with the range over the two optimized loads. Every pair
of ranges overlapped on Aether. On Copper the largest separation was one
level. These checks cover only the sampled views.

## Picture and startup checks

A separate probe toggled one feature at a time within the optimized
renderer. It compared the tighter near-camera test with broad caster
retention and progressive far visibility with synchronous refresh. Each
pose was captured with the feature off, on and off again in the same scene.
The probe redrew the sun shadow on every frame so shadow age stayed
constant across comparisons. Performance runs kept normal shadow scheduling.
Each of the three maps contributed eight near-camera checks, ten progressive
refresh checks and twelve fast turns, including translations and reversals.
Twenty-one captures landed inside an unfinished refresh. Of 90 comparisons,
89 matched the first control exactly. One differed by one channel level in
one pixel, with the same difference between the two controls. All 90 matched
the second control. These results cover the sampled camera paths only.

| Near-camera check | Calls before | Calls after | Triangles before | Triangles after |
| --- | ---: | ---: | ---: | ---: |
| Copper Metropolis | 395.9 | 244.5 | 1,724,408 | 1,185,335 |
| Aether Archipelago | 177.5 | 122.9 | 803,033 | 592,983 |
| Nature | 297.6 | 225.5 | 633,928 | 524,621 |

A seeded sweep compared the drawn maps with the reference visibility tests
over another 6,000 frames. The two fixtures covered a total of 4,787,589
required block visits. None were missing, including 933 frames during
progressive refresh. The cameras changed field of view, aspect ratio and
clip distances, stopped, reversed direction and teleported between positions.

The WebGPU regression test also compared four seam and handoff views
and the same colored revision at 25, 100 and 175 ms through a 200 ms fade.
All seven matched the unpacked reference exactly. Both generations stayed
packed and the fade advanced without copying geometry.

A separate four-run check isolated terrain compilation in Copper. Two near
groups were still bundled and 144 objects retained a main-camera exclusion
during compilation. Temporarily lifting both restrictions increased the mean
terrain compile call from 26 to 129 ms. Mean navigation-to-offline-readiness
time was 14.26 versus 14.64 seconds including the development server.
With CPU throttling applied after loading, the sum of submission timers
on frames 130–134 near the end of the first 180° turn averaged 13.04 ms
before and 7.46 ms after. This early probe counted nested shadow calls
twice. The window was chosen during profiling. These four diagnostics are
excluded from the main figures. The live benchmark times only the outer
submission.

## Regression checks

The engine suite passed 879 tests and the client suite passed 1,907.
Type checks, the production build and all seven browser tests passed.
The production checks cover module initialization, the compiler worker
and exclusion of the offline development entry.

Five separate 300-frame Copper cruises exercised automatic first entry,
Low, Medium, High and Ultra RT on the optimized runtime. Each completed
terrain publication with the expected graphics settings. On this machine
the automatic benchmark used GPU timestamps and took 129 ms. It selected
Ultra lighting and Ultra terrain at scale 1, stored the result in
isolated settings and skipped calibration on the second call. These short
checks are excluded from the Ultra timing tables.

## Reproduction

Run from the workspace root on hardware WebGPU. Use a fresh output filename
for each run. For a source comparison, run the same development harness in
both cases and switch only the runtime sources in `engine/src`,
`client/src/bootstrap` and `client/src/engine`. Retain the same DPR, camera
pitch, route and frame count. Worker packet timing can vary even at
identical poses.

```sh
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --motion cruise --cpu-rate 2 --out /tmp/copper-cruise.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --motion flight --out /tmp/copper-flight.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --motion turns --out /tmp/copper-turns.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --motion turns --cpu-rate 2 --out /tmp/copper-turns-slow.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --motion flight --frames 3600 --out /tmp/copper-long.json
npm run bench:render -- --profile ultra --world aether-archipelago --motion flight --out /tmp/aether-flight.json
npm run bench:render -- --profile ultra --world nature --pitch=-0.58 --motion flight --out /tmp/nature-flight.json
npm run bench:render -- --profile ultra --batches 72 --steps 12 --out /tmp/aether-offscreen.json
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.5 --batches 72 --steps 12 --out /tmp/copper-offscreen.json
SPACE_E2E_USE_SYSTEM_CHROME=1 npm run test:e2e -- distant-terrain.spec.ts --workers=1
```

See [development benchmarks](../../src/dev/README.md#measuring-motion-hitches)
for the JSON fields and the [Ultra terrain configuration](performance-ultra-terrain-2026-12-26.md)
for the preceding detail changes.

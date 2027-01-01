# WebGPU terrain detail and motion, December 31, 2026 (UTC)

We compared the working tree with `53f70da` on an Apple M1 Pro using
headless Chrome 159 with a hardware WebGPU adapter (Metal). The images,
work counts, offscreen timings and live frames answer different questions.
All comparisons below run in the same direction, baseline → revised.

Desktop Ultra preserves more distant gaps and edges. Against the fixed
2 m reference, average RGB error fell by 53% in Aether and 20% in Copper.
The extra detail added 0.21 ms per completed frame while turning in Aether.
Copper and Nature remained within 0.05 ms of their baseline on that test.
Installing the first 128 districts locally took 65–195 ms longer at the
median. The offline Copper flight showed the same 18.6 ms P99 frame gap
on both builds, with occasional longer gaps under CPU throttling.

## Image agreement

Each world uses eight fixed views aimed roughly 520 to 6,600 m along the
flat map. Distances on the rendered torus differ. Each view isolates the
same set of districts at 2560 × 1440, with the same camera, lighting,
post-processing, background and clock. Near meshes, sky and shadows are
hidden in the image test only. The reference forces the original 2 m mesh,
including all unmerged faces. This target can still contain LOD error.

For each view, subtract a no-terrain frame from the reference. Use pixels
with a change greater than 10 in any RGB channel to find the foreground.
Expand that mask's bounding rectangle by 32 pixels on every side and hold
it fixed for both candidates. Average the absolute errors of the three
8-bit color channels per pixel, then weight all eight views equally.
Mask error counts pixels in just one of the two masks, divided by the
reference mask area. It includes effects such as bloom.

| Ultra scene | RGB MAE | Change | RGB MAE inside mask | Mask error (%) |
| --- | ---: | ---: | ---: | ---: |
| Copper | 7.62 → 6.13 | -19.6% | 17.22 → 14.25 | 2.26 → 1.19 |
| Aether | 11.23 → 5.25 | -53.3% | 17.34 → 12.99 | 36.27 → 13.60 |
| Nature | 1.17 → 1.12 | -4.5% | 3.90 → 3.84 | 0.81 → 0.67 |

RGB error fell in 21 of the 24 Ultra views. The exceptions were Nature
views 2, 3 and 8, where it rose by 0.003, 0.087 and 0.174 on the 0–255
scale. The overall Nature change is small. At the farthest Aether target
(6.6 km on the flat map), the foreground mask error fell from 97% to 37%.
The islands have clearer gaps but still differ from the 2 m geometry.

To isolate other terrain presets, keep the Ultra lighting, viewport and
post-processing. Apply each preset's subdivision area and adaptive LOD
setting to the same districts. The image test loads the requested levels
for this subset. All 24 views at each of these three terrain presets had lower
RGB error. The full-ring replay below checks competition for space.

| Terrain RGB MAE | Copper | Aether | Nature |
| --- | ---: | ---: | ---: |
| High | 8.13 → 7.02 | 13.98 → 12.08 | 2.63 → 1.30 |
| Medium | 8.73 → 7.40 | 15.10 → 12.61 | 3.12 → 1.47 |
| Low | 9.93 → 8.16 | 18.04 → 14.37 | 3.49 → 1.58 |

With the same resident meshes on one page we turned culling off, then back
on, and read all four channels each time. Across the 24 revised views,
submitted faces including padding fell from 3,040,448 to 1,469,824 with
culling active. Both comparisons were pixel-identical in all 24 views.
The baseline passed the same test. A stricter cross-session check with a
fresh mesh load per setting found 75 pixels with a channel difference
greater than 10 out of 88,473,600 on the revised build. Loading a scene
again can change the result slightly. The 52% reduction above measures
culling within the new build. The old and new builds draw different meshes.

We repeated the same culling check in motion. Each world had one path
over 14 loaded districts and another over 16 districts crossing both
torus seams. Each path ran for 150 frames at 2560 × 1440 with fixed
resident geometry. We tested small steps, stops, a 180° turn in 15 frames
and rapid reversals. For each build, all 900 frames gave the same RGBA
hash with culling enabled, disabled and restored. We compared frames
within each build to isolate culling from LOD changes. This test excludes
streaming and mesh replacement.

A separate seeded ring stress test covered 23,808 frames across both
storage layouts and two camera paths. It exercised stops, rapid reversals,
field-of-view changes and teleports. Every one of the 6,651,567 required
blocks across these frames was present in the submitted runs. This tests
visibility on synthetic bounds. It does not compare materials or shading.

## Timings

An isolated loopback server supplied recorded VXL7 sources for 128 distinct
districts. Aether and Nature use seed 42, Copper uses 20260922. Both
versions selected from the same snapshots down to 1 m. Only the development
fixture's delivery changed. The engine still picks the levels, parses the
data, builds meshes on a worker, publishes them and runs visibility checks.
We alternated builds in four-run blocks (ABBA or BAAB). Chrome opened a
fresh page each time. A 3.5 s CPU preflight deferred runs above 18% average
host load. These are single-machine results with no concurrent builds or
other timed trials. The preflight cannot control GPU frequency or background
activity during a run.

### Throughput without the display cap

Each pose mode warms up for 16 batches and then submits 64 batches of eight
frames to an offscreen target. Each batch waits for the WebGPU queue to
drain. Average elapsed milliseconds per completed frame include both
submission and execution. No presentation or refresh interval enters
this number. Game simulation pauses during these batches. Ultra uses
a 1280 × 720 CSS viewport at DPR 2 and 100% resolution with shadows enabled.
A separate loop records 120 single-frame hardware timestamp spans per mode
after 16 warm-ups. Spans cover the first pass start through the last pass
end. The CPU waits for each sample, so these distributions differ from
batched throughput. The tables show median spans across both runs.

| Ultra scene | Completed ms/frame | P95 batch ms/frame | Median GPU span (ms) | Mean LOD CPU (ms) |
| --- | ---: | ---: | ---: | ---: |
| Copper still | 4.04 → 4.10 | 4.45 → 4.46 | 5.70 → 6.09 | 0.020 → 0.015 |
| Copper turn | 4.30 → 4.26 | 4.83 → 4.65 | 6.85 → 6.75 | 0.533 → 0.305 |
| Aether still | 2.20 → 2.58 | 2.38 → 3.02 | 2.16 → 2.49 | 0.010 → 0.011 |
| Aether turn | 2.39 → 2.59 | 2.64 → 2.93 | 2.23 → 2.62 | 0.337 → 0.344 |
| Nature still | 3.01 → 2.91 | 3.31 → 3.01 | 2.95 → 2.95 | 0.010 → 0.012 |
| Nature turn | 3.16 → 3.12 | 3.52 → 3.64 | 3.21 → 3.80 | 0.327 → 0.279 |

During the Copper turn, submissions rose from 504k to 626k far faces
per frame. Mean CPU time to submit the whole frame fell from 3.09 to
2.73 ms. Completed time changed by only 1%. Aether drew 282k → 480k,
with a cost of 0.21 ms per completed frame on turns and 0.38 ms at rest.
Its visible gaps and outlines improved the most. In Nature the turn
averaged 223k → 167k faces. Batched throughput improved slightly, but
the median single-frame GPU span rose from 3.21 to 3.80 ms. Fewer faces
do not guarantee faster GPU execution.

After the timed batches we moved the camera 16 m at a time, draining
the queue after each submitted frame until the worker, publication and
fades finished. Across 12 steps per run the average time until no work
was pending, excluding any remaining fade, changed from 64.5 to 59.7 ms
in Copper, 40.1 to 38.1 ms in Aether and 34.1 to 29.8 ms in Nature.
The game draws during this time. It is a latency to new detail, spread
across several frames. This fixture reuses the loaded district files.

The same throughput test with the other desktop presets uses each
preset's actual resolution, shadows, lighting and terrain. These are
completed milliseconds per frame. Compare within each row.

| Preset | Buffer (px) | Shadows | Copper turn (ms) | Aether turn (ms) |
| --- | ---: | ---: | ---: | ---: |
| High | 2560 × 1440 | on | 3.19 → 2.95 | 1.54 → 1.42 |
| Medium | 2560 × 1440 | off | 2.34 → 2.21 | 1.41 → 1.34 |
| Low | 1280 × 720 | off | 1.35 → 1.28 | 0.89 → 0.86 |

### Touch viewport and first entry

We repeated the two turn tests with a touch-enabled 844 × 390 CSS pixel
viewport and DPR 2. Chrome ran on the same M1 Pro throughout. This checks
the mobile presets and render sizes. It cannot predict phone GPU timing,
sustained thermal limits or battery life.

| Emulated preset | Buffer (px) | Lighting | Copper turn (ms) | Aether turn (ms) |
| --- | ---: | ---: | ---: | ---: |
| Ultra | 1688 × 780 | High | 1.989 → 1.889 | 0.927 → 0.855 |
| Medium | 844 × 390 | Medium | 1.137 → 1.047 | 0.785 → 0.720 |

In a separate first-entry check, both desktop and emulated touch contexts
selected Ultra on this GPU and reused calibration on the second call.
Desktop used Ultra lighting, a 12-chunk near radius and 512 MiB for
refinements. The touch preset used High lighting, eight chunks and 256 MiB.

The original offscreen capture assumed that every row was contiguous.
At both touch widths the GPU supplied padding to a 256-byte boundary.
Both builds used the corrected capture routine for these touch measurements.
It strips the padding before PNG encoding, outside the timed loop.

### Live movement

Each run keeps the HUD and game clock active for 900 frames after warm-up.
Flight turns in place, then travels 384 m and climbs 24 m. Crossings traverse
12 diagonal chunk boundaries. Turns alternate 15 frames of rotation with
45 frames at rest. The main-thread metric is time in the game callback.
Queue completion includes the callback, GPU queue and browser notification
delay. Neither describes the time the compositor presented an image.
Percentiles pool the samples across both runs of each build.

| Ultra route | CPU mean (ms) | CPU P99 (ms) | CPU > 8.33 ms | Completion mean (ms) | Gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper flight | 4.48 → 4.14 | 8.0 → 7.5 | 9 → 4 | 13.50 → 12.55 | 0 → 0 |
| Copper crossings | 3.47 → 3.58 | 6.8 → 6.7 | 1 → 1 | 11.57 → 10.80 | 0 → 0 |
| Copper turns | 3.55 → 3.45 | 7.0 → 6.7 | 1 → 3 | 11.61 → 11.42 | 0 → 0 |
| Aether flight | 3.11 → 2.91 | 6.1 → 5.9 | 0 → 1 | 10.07 → 10.96 | 0 → 0 |

On the Copper flight each 900-frame run started 121 → 76 visibility
queries. Mean work in the face arena fell from 0.82 to 0.54 ms. The
number of queue completion samples longer than 25 ms fell from 17 to 6
across the two runs. Aether flight queries fell from 120 to 76 while
mean completion time rose 0.89 ms. Copper crossings showed a small
rise in CPU mean as well as a slightly lower P99.

On the Copper stop-and-turn route, both revised runs exceeded 8.33 ms on
the second frame of a 180° turn over 15 frames. Each of these frames
spent 4.1 ms in the arena when the view left the prepared visibility
range. The slower of the two took 8.9 ms on the main thread. Rapid turns
can still force a full query. There were no gaps over 25 ms in any of
these four Ultra routes. With two trials per build, rare frames and small
differences are sensitive to background work. These measurements cannot
establish a sustained 120 Hz presentation rate.

For a check against the built-in fixture we repeated one Copper district
at all 128 positions. For a separate stress test with distinct districts
we slowed the Chrome CPU by 2.5× and stretched the same routes to 1,200
frames. This simulation leaves the GPU unchanged.

| Additional Copper route | CPU mean (ms) | CPU P99 (ms) | CPU peak (ms) | Completion mean (ms) | Gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Repeated district | 4.57 → 4.20 | 8.1 → 7.8 | 9.8 → 9.3 | 13.08 → 13.29 | 0 → 0 |
| 2.5× flight | 10.99 → 10.57 | 21.0 → 19.5 | 25.7 → 24.0 | 26.79 → 25.70 | 8 → 5 |
| 2.5× crossings | 9.82 → 9.69 | 18.8 → 17.5 | 25.0 → 22.5 | 22.52 → 22.11 | 3 → 2 |

### Offline build with keyboard input

We served the two offline builds locally and set the same Ultra preferences
in a fresh browser profile for each run. We entered flight, gained altitude,
looked down by 0.66 radians and held Control and W with pointer lock.
We verified pitch and level flight using the saved positions. Both builds
used 2560 × 1440.

Each row uses two runs per build with 1,199 measured intervals per run.
Travel is the mean horizontal displacement between saves. Speed and distance
can vary with the game clock. Callback work sums the elapsed time inside all
animation callbacks at a given timestamp. The gap measures time between
the first callback starts at successive timestamps. This differs from the
instrumented game callback above. No tracing was active.

| Offline Copper | Travel (m) | Callback mean (ms) | Callback P99 (ms) | Gap P99 (ms) | Gaps > 25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Normal | 509.0 → 508.4 | 3.62 → 3.70 | 6.0 → 6.4 | 18.6 → 18.6 | 0 → 0 |
| 2.5× CPU | 509.0 → 509.7 | 10.48 → 10.49 | 17.3 → 17.6 | 19.6 → 20.3 | 2 → 4 |

The normal build had no gaps over 25 ms in either version. One revised
callback exceeded 8.33 ms. At 2.5× CPU slowdown, mean callback work was
stable, the worst callback improved from 23.7 to 21.3 ms, and the count
over 16.67 ms rose from 35 to 49. The longest interval fell from 31.3
to 29.2 ms, despite two extra intervals over 25 ms. These small counts
do not establish a reduction in rare stalls. Extra Ultra detail has a
measurable cost on this route.

## Data and work counts

### Time to install terrain in the browser

For the 28 desktop Ultra offscreen and live runs with distinct districts
at normal CPU speed, we timed the interval from the first local file
request to the end of the first poll that installed all 128 districts.
The table shows medians, including the overview and all subsequent
bodies in that poll. The development fixture serves uncompressed files
through loopback. The game can still have pending
mesh work after the poll.

| Scene | Runs per build | Raw MiB | Installation (ms) |
| --- | ---: | ---: | ---: |
| Copper | 8 | 210.6 → 316.6 | 780 → 975 |
| Aether | 4 | 204.0 → 288.7 | 780 → 961 |
| Nature | 2 | 69.7 → 83.7 | 474 → 539 |

Desktop Ultra spends significantly more data to reach full detail. One
revised Aether run took 1,708 ms. The client uses a separate overview
for entry. This test covers the local fixture's detailed load.
Time to playable entry can differ. Network speed, body compression,
caching and the amount of already generated terrain can change the cost.
The independent Node selector below has its own camera positions, uses
one target file per district and reports the final working set.

### Geometry at each preset

The Node replay uses three fixed poses per world, matched by source hash.
These numbers are pose means. Each pose uses a frozen mesh and ownership
mask for a 96-frame moving turn. The upload column uses a separate 192 m
walk in 16 m steps. Source counts selected snapshot bytes. Arena counts
allocated face, map and index buffers. Plan counts worker span and color
arrays after initial planning. These values exclude JavaScript objects,
in-flight data and all other game resources.

| Ultra desktop | Source MiB | Arena MiB | Plan MiB | Moving faces (k) | 192 m uploads (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Copper | 141.5 → 224.7 | 29.8 → 43.3 | 0.0 → 5.4 | 437 → 540 | 9.7 → 9.9 |
| Aether | 151.4 → 209.9 | 21.7 → 43.3 | 0.0 → 4.2 | 318 → 505 | 12.3 → 10.2 |
| Nature | 48.6 → 59.8 | 16.3 → 16.3 | 0.0 → 1.3 | 216 → 144 | 4.6 → 2.1 |

Moving faces per frame in thousands, including partial block padding, with
the other desktop and mobile settings. All tests use a height of 720 CSS
pixels. The mobile rows simulate terrain settings only. Hardware, touch UI,
GPU speed and thermal behavior on a phone remain untested.

| Terrain preset | Copper | Aether | Nature |
| --- | ---: | ---: | ---: |
| Desktop high | 336 → 256 | 259 → 217 | 159 → 90 |
| Desktop medium | 271 → 209 | 224 → 190 | 125 → 73 |
| Desktop low | 209 → 162 | 177 → 152 | 103 → 63 |
| Mobile ultra | 364 → 279 | 280 → 235 | 166 → 96 |
| Mobile high | 322 → 247 | 242 → 204 | 148 → 87 |
| Mobile medium | 230 → 178 | 191 → 163 | 109 → 66 |
| Mobile low | 189 → 143 | 153 → 129 | 94 → 60 |

The desktop Ultra preset keeps its 512 MiB refinement and 256 MiB
geometry limits. It spends more of the available space in the two
structurally dense worlds. The largest selected source set at the three
Copper poses rose from 178.5 to 266.4 MiB. In Aether it rose from
185.9 to 246.4 MiB. Timing a replay after the data has loaded will miss this cost.

For the seven other presets, all 63 individual source selections matched
the baseline in byte count. Moving face counts fell by 14–43% across
the 21 scene and preset averages. Mobile Ultra selects High lighting and
therefore skips the cinematic extension to the far detail range. These
comparisons pair graphics and terrain tiers. Auto calibration can select
different tiers for geometry and lighting.

The streaming budget counts refinements over mandatory whole-world
coverage. This matters on the mobile Low Aether spawn. The selector used
63.10 MiB of a 64 MiB refinement budget plus 1.51 MiB of 64 m coverage.
The inspector reports both parts. All 144 records including both builds
repeated exactly on a second replay. All refinement allocations stayed
within the configured limits.

### Source changes during longer trips

We also replayed the source selector from the first pose, moving east
along the ring and back. Every step finished installing the chosen VXL7
files before taking another step. We counted changed district levels
after the initial load, including downgrades. Replacement MiB sums their
raw file sizes including repeated reads. These values estimate work for
the loader. They exclude decompression, caching and network timing.

| Desktop Ultra | Initial MiB | Changes over 1,024 m each way | Changes over 8,192 m each way | Replacement MiB on long trip |
| --- | ---: | ---: | ---: | ---: |
| Copper | 178.5 → 266.4 | 37 → 23 | 532 → 369 | 2,555 → 2,173 |
| Aether | 185.9 → 246.4 | 32 → 24 | 506 → 353 | 2,178 → 1,893 |
| Nature | 58.4 → 69.3 | 38 → 38 | 284 → 263 | 447 → 445 |

The short route used 16 m steps and the long route used 32 m steps.
On the long route the baseline loaded a finer file than the current view
requested 179 times in Copper and 166 times in Aether to retain detail.
The revised selector accepts an already installed level whole or spends
those bytes on the current view. Neither build missed an ordinary or
optional request at the default 512 MiB during these trips.

With a 256 MiB source limit the long trip had 1,094 → 792 changes in
Copper, 1,429 → 707 in Aether and 356 → 366 in Nature. Nature needed
less data despite the extra changes (660 → 571 MiB). All three worlds
met ordinary requests. At a manual 192 MiB limit, Copper and Aether
still missed 38 and 159 ordinary district requests across the trip in
both versions. The revised selector postponed more optional upgrades.
Changes fell from 4,496 to 1,191 and 3,753 to 1,295 respectively.
Ultra can still lose detail when the budget cannot hold the working set.

### Coverage before projection

An independent check expanded each oriented rectangle to its individual
grid cells before and after merging. Across all 384 districts and the
2, 4, 8 and 16 m grids, the planner reduced 79,441,683 quad records to
57,190,663. Each of 150,311,334 oriented cells matched exactly once. All
495,774 special-material faces retained their original records. Ordinary
cells stayed within the merge tolerance relative to the selected surface
color. These counts include all four levels, even ones never drawn together.
This check covers flat grid occupancy before fitting, torus curvature and
rasterization. The image comparisons cover the rendered result.

## Implementation

- The planner measures occupied volume from signed horizontal faces in a
  closed brick. It compares adjacent levels and discounts artificial walls
  on brick boundaries. Losing holes and ledges earns more detail than
  rounding a flat roof to a coarser plane. The source poll checks occupied
  brick spheres, discounts continuous low ground and gives the base view
  priority over extra levels. A turn alone cannot request a different mip.
- Source selection scales extra reach with the data budget. When loading
  a new optional level it leaves room for up to four nearby transitions,
  capped at a quarter of the refinement budget. Already installed levels
  can use this space. Among surplus sources, the larger projected cell
  gets priority. This applies to both local and remote selection.
- Regular bricks fit to their recorded extents. Ordinary faces can recover
  color from finer exposed faces with the same direction. Flat adjacent
  rectangles can share a draw record when their colors stay within 12 codes
  per channel of the first face, or 6 on the 2 m grid. The narrower
  torus axis gets shorter spans.
  Special materials, fixed references, mixed grids and texture proxies
  retain their separate handling.
- The planner counts actual packed faces during budget probes and backs
  off optional detail before raising the global area target. Worker-side
  plans are shared across repeated sources. They leave the wire format and
  the original mips unchanged.
- Visibility queries keep the preceding separating plane as a hint. They
  retest the root with the current frustum and deformation margin. During
  travel, prediction only moves the query center. Both current and retiring
  lists must cover the real camera until migration finishes. A short
  step during a turn retains the 6 m limit for both lists. The renderer
  measures rotation against the last actual camera. Starting a migration
  on a map publication halves the first slice if at least three slices
  remain. A changed ownership mask still takes effect immediately. During
  idle frames the worker-built trees and CPU lists can prepare a turn or
  short step. The published GPU map stays tight. The next frame checks
  both the camera guard and near ownership before using the prepared list.
- The worker projects each face's four corners directly and shares its
  diagonal between the two normal tests. It compares squared distances
  to the mean normal and takes a single square root per cone. A Node replay
  of 108 packed inputs (3,776,003 faces) produced byte-identical bounds.
  The table separates this CPU work from frame timings.

All three runs used the same 108 inputs, with three warm-up passes and
11 measured passes per version, alternating order. The first pass verified
a hash of every output byte. The two builds matched within each runtime.
The task covers a full set of captures, much more than a single frame.

| Execution environment | Median per 3.78 M faces (ms) | Change |
| --- | ---: | ---: |
| Node 24.22.1 | 422.9 → 298.2 | -29.5% |
| Chrome 159 Worker | 314.4 → 189.9 | -39.6% |
| Firefox 162 Worker | 489.0 → 262.0 | -46.4% |

Headless Firefox exposed the WebGPU API but returned no adapter for the
default, high-performance and low-power requests on this machine. Its
measurement runs the CPU routine in a dedicated Worker. All GPU results
in this report come from Chrome.

## Checking a different device

To compare work counts, record the inputs once and replay from the same
directory with identical minimum, world and camera. Change the tier or add
`--mobile` to check budgets. For comparisons with the earlier planner,
use the same harness and adapt the old range container to use
`ranges.get(id)` and `ranges.values()`.

```sh
npm run --silent inspect:ultra -- --1m --ring --world copper-metropolis --record .local/copper-ring
npm run --silent inspect:ultra -- --1m --ring --world copper-metropolis --replay .local/copper-ring
npm run --silent inspect:ultra -- --1m --ring --world copper-metropolis --tier low --mobile --replay .local/copper-ring
```

For quick browser comparisons the stock fixture repeats one district at
128 positions, so its timings are only comparable to other stock runs.
It exercises the same offscreen loop, queue drain and live motion routes.
Use the same browser, hardware adapter, display, viewport, profile and
background load for both versions.

```sh
npm run bench:render -- --mobile --profile auto --batches 8 --steps 2
npm run bench:render -- --mobile --profile medium --world copper-metropolis --batches 64 --steps 12
npm run bench:render -- --profile ultra --world aether-archipelago --batches 64 --steps 12
npm run bench:render -- --profile ultra --world copper-metropolis --pitch=-0.42 --motion flight --frames 900 --completion
```

These runs characterize a settled local scene. They do not measure network
latency, concurrent downloads over a game server, or a cold production
launch. Larger requests can extend the time to full detail. Recheck the
budget and tail latency before extending the Ultra reach further.

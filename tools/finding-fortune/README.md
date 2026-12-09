# Sandbox engine experiments

The experiments use real EntropyDrop Space generators and packed terrain, with separate CPU and WebGPU measurements. The hypotheses come from [Finding Fortune's sandbox techniques video](https://www.youtube.com/watch?v=98JkpbWKtTc).

## Reproduce

From the workspace root with its normal Node and npm dependencies installed:

```sh
node tools/finding-fortune/cpu.ts
node tools/finding-fortune/scenes.ts
node tools/finding-fortune/browser.mjs
```

Run one command at a time to avoid contention during CPU and GPU timing. The browser runner uses system Chrome and a local fixture server. It prints the adapter and timing method, and checks WebGPU validation before saving results. All commands accept an optional output directory as their first argument. The default is `.local/finding-fortune/`, which holds per-sample JSON, seed-42 cave volumes, packed fixtures and full-size PNGs. The renderer labels queue-completion timing if the adapter lacks timestamp queries. Hardware clipping is tested when the adapter exposes `clip-distances`.

## CPU experiments

The measurements use Node 24.22.1 and alternate reference/candidate execution after warmup. The numbers below are from the local Apple Silicon machine. One terrain sweep includes 64 consecutive chunk requests, with wrapped coordinates at the seams.

### Aether structure planning

The candidate computes island sites once per 128-metre tile and filters them to the exact existing chunk's planning bounds. It memoizes each directed bridge endpoint calculation within a sweep. Per-chunk bridge selection and rasterization keep their existing order. All 192 test chunk results match by SHA-256 over blocks, colors, materials, packed micro details and standard mesh output.

| Layout | Island calls requiring a regional plan | Bridge shore computations | Generation p50, ms | Generation plus standard mesh p50, ms | Generation plus standard mesh p95, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spawn sweep | 64 → 4 | 6,384 → 168 | 189.61 → 103.59 | 202.26 → 117.54 | 205.69 → 118.06 |
| Double wrap seam | 64 → 9 | 5,464 → 444 | 157.87 → 80.40 | 168.87 → 90.78 | 172.84 → 92.99 |
| Second seed, tile boundaries | 64 → 4 | 4,878 → 136 | 137.71 → 46.93 | 143.77 → 52.10 | 145.78 → 52.52 |

These are serial generator and mesher costs. The test includes allocation and standard mesh construction without a Web Worker message round trip, collision publication, network, or browser frames. The optional generator hooks keep the baseline available. For a live integration, measure worker reuse, memory retention and the delay from teleport to ready near terrain.

### Standard voxel face masks and bulk fill

The mask candidate builds occupied and opaque bit rows. These mark candidate faces in groups of 16, including transparent neighbors and temporary cut faces. It preserves the reference face order, standard mesh assembly and output bytes. The test covers player-style transparent edits, glow material, and a mixed real/missing halo. Times include writing the input and copying the output from WASM.

| Fixture | Chunks | Faces | Standard mesh p50, ms | Standard mesh p95, ms |
| --- | ---: | ---: | ---: | ---: |
| Nature | 3 | 1,866 | 0.486 → 0.214 | 0.576 → 0.270 |
| Copper | 3 | 9,282 | 1.483 → 0.794 | 1.609 → 0.881 |
| Aether | 3 | 8,751 | 1.350 → 0.789 | 1.600 → 0.903 |
| Skyweave | 3 | 3,839 | 0.589 → 0.376 | 0.965 → 0.719 |
| Transparent edit and halo | 1 | 3,621 | 0.428 → 0.296 | 0.495 → 0.356 |

Both variants emit the same quad count and use the same standard vertex and index emitter. This isolates the neighbor scan and excludes an alternate greedy merging policy.

The separate fill experiment keeps existing X-contiguous layout. For 120 overlapping paints of widths 2, 8 and 16, block `memory.fill` with paired color writes produced identical bytes. Median times were 0.025 → 0.076 ms, 0.059 → 0.089 ms and 0.110 → 0.121 ms. Retain the current row loop for these workloads.

### Cave generation

Each seed produces a 96 × 64 × 96 binary volume across both torus wrap seams. Dense JavaScript Simplex is compared with a 4 m trilinear grid using the same noise. A two-step binary six-neighbor majority in WASM is compared with the interpolated path. All paths emit byte masks and reproduce overlapping subregions and coordinates across both horizontal periods. The WASM cellular automaton also agrees with a 4,608-cell scalar oracle crossing a vertical word boundary.

| Seed | Dense Simplex p50, ms | Interpolated p50, ms | Binary CA p50, ms | Largest 2 m clearance component, interpolated → CA |
| --- | ---: | ---: | ---: | ---: |
| 42 | 44.54 | 8.87 | 0.74 | 99.8% → 6.9% |
| 1847 | 51.66 | 10.50 | 0.74 | 99.9% → 3.9% |
| 20260922 | 51.61 | 10.47 | 0.76 | 99.9% → 2.3% |

The clearance check requires a 2 × 2 × 2 air volume and six-connected anchor positions. With a one-cell test, both methods reach opposite sides on both horizontal axes. With 2 m clearance, interpolated noise still reaches both sides for all seeds. The tested CA reaches neither side for all seeds. Interpolation is the stronger starting point for traversable caves. The local timings include differences between JavaScript and WASM and cover mask generation before excavation, meshing or collision.

## WebGPU experiments

The runner renders opaque packed quads with a fixed shaded color on system Chrome. Each measured mode is interleaved within a camera case. After warmup, 26 timed batches contain 12 sequential render frames apiece. Color/depth readbacks and residency probes run outside the measured batches. The engine simulation, lighting passes, client streaming and display presentation are outside this fixture. The torus path uses the same geometric embedding as Space, without camera-local view correction.

The final run used Chrome 158.0.8127.89, the Apple `metal-3` adapter and GPU timestamps at 1024 × 512.

### Skyweave first-view landmarks

The baseline reproduces the client overview's 32 m height and color samples. Both overview variants draw the same detailed near bricks from the 2 m reference. The 512 × 512 m fixture adds 4 m or 8 m volume faces whose upper edge is at least 16 m above the local ground. The layers cost 22.8 KiB and 11.4 KiB gzip, respectively. The same region at 2 m costs 389.6 KiB gzip. These are packed face bytes before a production manifest, cache or network path.

The reference is the full 2 m region. Recall is the fraction of its skyline pixels restored where the baseline displays sky. Precision is the fraction of newly covered sky pixels that the reference also covers.

| View | 4 m recall | 4 m precision | 8 m recall | 8 m precision | GPU p50 baseline → 4 m, ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spawn toward the interchange | 87.4% | 63.6% | 88.9% | 41.5% | 0.075 → 0.112 |
| Spawn north | 51.5% | 59.0% | 54.8% | 27.0% | 0.074 → 0.113 |
| Approaching from the west | 13.9% | 68.4% | 16.9% | 44.1% | 0.071 → 0.113 |

Both overlays reveal recognizable features, including the interchange bridge. The 4 m overlay reduces the extra silhouettes of the 8 m overlay by 60–76% in the three views. It still overstates parts of the skyline and misses most of the approach silhouette. Prefer a shortlist of meaningful features with thickness-aware proxies for further work. The offline screenshot and bytes tests do not measure login, network arrival or the first interactive frame.

### Oversized triangle clipping

The control uses two indexed triangles. Both candidates submit one oversized triangle covering the rectangle, using a fragment discard or two hardware clip distances. Extrapolation uses the actual positions of three original corners in homogeneous clip space. On a torus the fourth corner generally falls off that plane. The WGSL feature is described under [clip distances](https://www.w3.org/TR/WGSL/#clip_distances), and WebGPU describes [primitive clipping](https://www.w3.org/TR/webgpu/#primitive-clipping).

| View | Indexed quad p50, ms | Fragment clip p50, ms | Hardware clip p50, ms |
| --- | ---: | ---: | ---: |
| Copper street, flat | 0.521 | 0.915 | 2.132 |
| Copper street, torus | 0.519 | 1.407 | 2.442 |
| Aether across seams, flat | 0.071 | 0.134 | 0.330 |
| Aether across seams, torus | 0.072 | 0.199 | 0.358 |

Both clipping methods lose throughout the 12 fixed camera cases. In the torus seam view, the hardware candidate changes 1,144 pixels and loses coverage at 142 pixels. Some flat views match in color, but finite precision and rasterization at shared edges can also change flat outputs. Keep indexed quads for these workloads.

### GPU frustum and Hi-Z occlusion

The control draws all packed faces. The frustum and Hi-Z variants draw the same nearest seed clusters before compacting the remaining faces into an indirect draw. Hi-Z uses current-frame depth, max reduction, conservative projected bounds and an extra pixel of padding. Its timings include the seed and final draw passes, reduction, culling and compaction. The comparison with frustum-only isolates the increment from Hi-Z.

| Torus view | Draw all p50, ms | GPU frustum p50, ms | GPU frustum + Hi-Z p50, ms | Frustum → Hi-Z submitted faces |
| --- | ---: | ---: | ---: | ---: |
| Copper street | 0.519 | 0.275 | 0.241 | 113,794 → 44,918 |
| Copper close to architecture | 0.522 | 0.304 | 0.240 | 120,804 → 42,521 |
| Copper turn | 0.515 | 0.238 | 0.256 | 94,392 → 49,025 |
| Copper roofs | 0.518 | 0.277 | 0.285 | 105,707 → 63,867 |
| Aether across seams | 0.072 | 0.152 | 0.178 | 22,357 → 16,687 |
| Aether seam turn | 0.071 | 0.147 | 0.189 | 21,387 → 21,387 |

The first implementation used unordered atomic allocation of visible face ranges. Five of 26 moving frames contained 1–3 color differences at equal depth. Stable compaction preserves source order and produces identical color and depth in the 12 fixed comparisons and all 26 moving/residency probes. The latter change which test bricks are resident during a camera path, including a path across both wrapped axes. The prefix calculation scans the preceding cluster counts and the largest fixture contains 88 clusters. The fixture covers opaque terrain in isolation. A production comparison would include LOD handoff, shadows, transparency and the Three.js submission path. The wins justify a Copper-focused follow-up if GPU geometry is the bottleneck, and the Aether result argues for keeping the current path in light scenes. The depth pyramid follows the conservative max-depth approach described in [Hierarchical Depth Buffers](https://miketuritzin.com/post/hierarchical-depth-buffers/).

## Verification

The engine and experiment TypeScript checks and 26 targeted Aether, mixed-biome and near-terrain streaming tests passed. A separate preparation run reproduced all six GPU fixture binaries byte for byte. The workspace-wide English-only check reports existing text in other files. The experiment sources and the modified Aether generator contain no flagged Han text.

## December 2 retest with background activity

Two CPU rounds and two GPU rounds ran sequentially after the user chose to keep the current background load. All six rebuilt fixtures matched the original binaries. Before the CPU rounds, sampled CPU idle was 75–80% while Firefox content and GPU helper processes were active. The GPU driver reported 9% and 10% device utilization immediately before the two GPU rounds. These are snapshots of the current-load environment. Comparisons use p50 within each round.

| Experiment | Result across both rounds |
| --- | --- |
| Aether planning plus standard mesh | 42–64% less CPU time across the three 64-chunk layouts. The spawn case was 202.61 → 117.66 ms and 202.29 → 116.45 ms. All 192 chunk and mesh hashes matched in each round. |
| Standard mesh and bulk fill | Masks took 30–55% less time across five layouts with identical output bytes. Bulk fill took 10–209% longer across three row widths. |
| Skyweave landmarks | Both rounds reproduced the same skyline pixel counts. The 4 m pass took 0.113–0.139 ms, up from 0.112–0.113 ms in the earlier run. The interchange view recovered 87.4% of missing skyline pixels. |
| Oversized triangle | Both clipping methods lost in every fixed case. The fastest fragment-clip result still took at least 1.75 times the indexed quad time. Hardware clipping again lost coverage at 142 pixels in the Aether seam view. |
| Hi-Z | Relative to GPU frustum culling, Copper street took 12.1% and 12.2% less time, and Copper close to architecture took 20.5% and 19.2% less. Both Copper turn and roofs took longer. The two Aether views took 16–29% longer. All 12 fixed and 26 moving cases matched color and depth in each round. |
| Caves | Trilinear interpolation was 4.9–5.1 times as fast as dense Simplex. Binary CA medians were 0.74–0.75 ms. The 2 m clearance outcome repeated for all three seeds. |

The retest preserves the same decisions under the measured load. The larger spread in Skyweave's absolute timing shows why per-round relative comparisons and image checks are reported alongside elapsed time. The runs cover isolated workloads and do not establish a background-free baseline or full-game performance.

Raw timing samples and the comparison against the first run are in `.local/finding-fortune-retest/observed-load/`. Each round has its own `cpu.json` and `gpu.json`. The combined `summary.json` includes background snapshots, p50/p95 pairs and correctness counts.

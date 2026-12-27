# WebGPU Ultra distant terrain, December 26, 2026

The browser and offline clients use the same terrain planner. The comparison
starts at `92413e9`. It measures selected detail, submitted geometry, buffer
updates and image differences. Background load affects elapsed time, so the
results do not estimate frame rate or frame latency.

## Aether Archipelago

The main comparison uses all 128 distinct districts of generator 3, seed 42.
Both revisions received the same generated levels, with a 2 m minimum.
The client selected sources from the 64 m overviews before the planner
selected individual 64 m bricks. Each row starts from a fresh view. The
recorded ring had input fingerprint
`903d4822170957f7526f6ee2473608256c4349b26b1f4a495f33f4921b20f283`.

| Camera | Nonempty bricks at 8 m or finer | At 16 m or finer | Resident faces | Source MiB | Arena MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spawn | 2,941 → 3,646 | 6,710 → 10,678 | 1,002,871 → 1,166,880 | 77.27 → 84.56 | 18.00 → 24.38 |
| High seam | 2,259 → 2,814 | 5,201 → 7,807 | 675,746 → 800,597 | 59.91 → 66.74 | 18.00 → 16.25 |
| Oblique | 2,857 → 3,529 | 6,555 → 10,315 | 949,352 → 1,107,664 | 75.97 → 82.00 | 18.00 → 24.38 |

Fine brick counts cover the full 360° working set. The number selected at
2 m was unchanged in all three views. Source bytes include the uncompressed
selected snapshots. Arena bytes include allocated face, remap and index
buffers, including unused capacity. They exclude other GPU resources and
worker and application memory. More detail can push a view onto a second
page. A half-sized spill page limits this cost.

| Camera | Still faces | Turning faces/frame | Moving turn faces/frame | Turn map bytes/frame | Repacked on a 192 m walk |
| --- | ---: | ---: | ---: | ---: | ---: |
| Spawn | 276,544 → 202,176 | 311,439 → 244,694 | 386,279 → 299,569 | 92,716 → 9,158 | 557,605 → 489,837 |
| High seam | 163,520 → 159,552 | 203,625 → 192,971 | 240,527 → 219,919 | 66,873 → 7,882 | 428,170 → 337,997 |
| Oblique | 166,176 → 97,664 | 358,325 → 289,992 | 418,009 → 352,748 | 96,822 → 9,276 | 510,587 → 446,993 |

Submitted face counts include padded lanes. A remap update changes which
blocks the shader draws. The byte counts cover only those requested buffer
updates. The walk counts faces in replacement worker tiles, with source
availability fixed. Streaming, near terrain, simulation, command submission,
post-processing and presentation can each limit real performance.

## Image check

Chrome used the hardware WebGPU adapter on Apple Metal 3. The camera looked
from spawn toward the bent world point (6400, 118, 1024). Lighting,
background, exposure and Ultra effects were fixed. The view isolated six
real Aether districts (X 11–13, Z 1–2), with near terrain and UI hidden.
The camera rendered only the central 1280 × 640 of a virtual 2560 × 1440
frame using a view offset. Visibility used this same smaller frustum. The
image metric is mean absolute RGB channel difference on a 0–255 scale.

| Configuration | Finest source by X (m) | Faces for this crop | Error vs fixed 2 m |
| --- | --- | ---: | ---: |
| Previous Ultra | 8, 8, 4 | 40,928 | 8.85 |
| Updated renderer with extra detail disabled | 8, 8, 4 | 29,312 | — |
| Updated Ultra | 8, 4, 4 | 35,968 | 7.46 |
| Fixed 2 m reference | 2, 2, 2 | 444,416 | 0 |

In this view, error decreased 15.7% and submitted faces decreased 12.1%.
The 2 m reference is itself a simplified mesh. Other scenes can differ.
Disabling the new block culling produced an identical image in this view.
At the same detail level, grouping faces by orientation changed the winner
of some equal-depth ties. Depth matched exactly and 359 of 819,200 crop
pixels (0.044%) differed by more than eight in at least one channel.
The dedicated seam and handoff tests compare packed and unmerged pixels.
A separate 1,131,540-face view exercised both page sizes and matched with
program sharing on and off.

## Post-processing check

With the terrain held out of the comparison, a fixed scene contained
occluders, metal, emission, sky and distant surfaces. The hardware WebGPU
test compared the old and new effects at nine combinations of resolution,
sun direction and secondary-pass scale per preset, including odd dimensions
and 1920 × 1080. Both Ultra and Ultra RT differed by at most 2 out of 255
in any final output channel across those cases.

In the generated Ultra WGSL, the 12-step contact loop previously contained
six depth load sites, some in nested branches. It now contains one. The
four neighboring depth reads and the initial sine/cosine pair are outside
the loop. The atmosphere shader contains one four-tap reconstruction for
near lighting and a filtered shaft sample for distant surfaces. These
are counts in generated shader source. Actual operations depend on the
pixel, branch decisions and GPU compiler.

## What changed

- Ultra and Ultra RT move the 8, 16 and 32+ m subdivision thresholds out
  by 6%, 20% and 40%. The source selector funds the base view first. The
  planner tapers the extra reach as it approaches the geometry budget.
  The current view position and CSS viewport size drive selection. A turn
  alone can change visibility without rebuilding the mesh.
- A 3 KiB table per ordinary district keeps the occupied bounds of closed
  bricks. Moving the outer grid planes toward these bounds preserves thin
  platforms without adding faces. Astra's mixed grids, fixed references
  and texture proxies bypass this adjustment.
- The worker groups complete 16-face blocks by direction and splits busy
  tiles into columns. The renderer accounts for the camera's local torus
  correction when rejecting off-screen blocks. Aligned natural terrain
  uses one 32-bit map entry per block. Baked or unaligned data retain the
  general layout.
- Ordinary offline generation reduces the full 1 m volume but skips building
  unused 1 m meshes. Astra survey districts retain their 1 m source. Large
  local snapshots use the codec worker for validation and bounds. The
  online path still verifies snapshot digests. The file format is unchanged.
- The Ultra shader reuses depth reads and reconstructed normals, rotates
  the 12 ambient occlusion taps from one initial angle and samples distant
  light shafts with hardware filtering. Near surfaces retain depth-aware
  filtering. The geometry tables above do not measure shader savings.

## Reproduce the work counts

From the workspace root, run one of the following on the same Node version.
The reference environment used Node 24.22.1.

```sh
npm run --silent inspect:ultra -- --ring
npm run --silent inspect:ultra
npm run --silent inspect:ultra -- --1m
```

The ring run generates the entire world and emits one JSON line per pose.
The two shorter runs repeat district (16, 2) across all positions for
versions 3, 2, 1, 18, 16 and 19 with all source levels available. Compare
matching camera, minimum cell size and terrain fingerprint. The command
reports the current checkout. The tables preserve the baseline.

For a controlled comparison, use [record and replay](../../../README.md#ultra-terrain-work-counts).
Recording stores the generator's raw height lattice and face levels. Replay
recomputes all bounds, selections and visibility from those bytes. Without
fixed inputs, repeated generation of the 1 m Atomic fixtures sometimes
changed the input fingerprint and 8–9 of roughly 1.2 million resident
faces. The inspection command uses Node's predictable mode to reduce
runtime variability. Use the same recording for both revisions when exact
agreement matters. This option has no effect on the game.

The camera uses a 75° vertical field of view, 16:9 aspect, 720 CSS pixels of
height and clipping planes at 0.1 and 10,000 m. The area target is 48 px²,
the geometry budget is 256 MiB, the source budget is 512 MiB and the render
distance is 2,048 chunks. A circular 12-chunk handoff marks near terrain
as ready. Texture proxies are off.

| Camera | Position in metres | Pitch and yaw in radians |
| --- | --- | --- |
| Spawn | 8192.5, 181.62, 1024.5 | 0.2, π/2 |
| High seam | 16380, 248, 2044 | -0.3, 1.9 |
| Oblique | 7369, 196, 788 | 0.08, 2.9 |

Each 96-frame trace sweeps the yaw by a sinusoidal ±0.9 radians. The
moving trace also advances 0.6 m per frame along X. The initial mesh
and handoff remain fixed to isolate visibility. A separate walk replans
at 16 m intervals. Worker deltas feed the arena directly to remove
wall-clock slicing and fade timing from the comparison.

Across the 12 repeated-district cases, 8 m or finer brick counts rose
21.3–23.3%, turning face counts fell 11.6–30.4% and moving turn face
counts fell 10.7–24.4%. A separate source selection check used the same
six generators, both source minima and 32, 64, 128, 256 and 512 MiB.
No selected district lost resolution at those initial poses. Movement,
cache history, custom settings and other worlds can change the outcome.

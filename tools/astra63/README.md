# Astra 63 Ring

This directory contains the archived map source and analysis tools for
generator 17. Space excludes it from online, local development and standard
offline world selection. The independent distribution contains the playable
map and its own launcher. Existing map saves remain under their original IDs.

## Standalone package

Keep the launcher with its bundled `app` folder. The regular Space build
has a different set of worlds. The standalone package starts at Meridian
and resumes the saved location on later visits. The following notes refer
only to that distribution.

The orchard viewpoint uses a 40 degree vertical field of view in Flat mode.
The camera looks west from (8192.5, 35.62, 1024.5). The original framing is
1916 by 821. Enable distant terrain, Ultra lighting and shadows.

Only Astra opts into a periodic Flat view. While the camera moves, the
renderer centres a single unfolded map on the nearest 512 m zone boundary.
The outer cuts stay at least 768 m away on the short axis. Near terrain,
shadow casters, projected pick geometry and distant commands on the other
side of a storage edge use the adjacent copy. A distant quad uses one owner
for all its corners to prevent a face stretching across the entire map.
Asynchronous LOD jobs keep the window captured with their camera. The source
tiles, coverage masks, collision data and world saves retain canonical keys.
Ring continues to use the curved projection.

### Walk across both joins

The **Ring crossings** group places you on the centreline twelve metres
before each join. These sites are calculated from the grade and chainage of
the generated road. Hold forward and steer along the centre dashes.

| Site key | Route with seed 42 | What to follow |
| --- | --- | --- |
| `seam-road` | 15 | Valley descent and rise at the X join |
| `seam-tunnel` | 20 | Arch ribs and conduits inside a rising Z tunnel |
| `seam-bridge` | 24 | Viaduct deck and both guard rails at the Z join |
| `seam-bend` | 26 | Follow the curve through Z and back after 27 m |

The bend crosses the same line twice. A straight walk between its endpoints
would skip both crossings. For the shared corner use `site=meridian` and walk
around the sculpture. These shortcuts work in the standalone game.

## Map and geometry

* The world spans 16,384 by 2,048 metres. Authoring coordinates are relative
  to (8192, 0, 1024). The main route and outer route are closed loops.
  Thirteen passes link them. Routes use connected gates and continuous
  chainage for their grade, markings, bridge decks, rails and tunnels.
* The seed determines site offsets, alignments, parcels, public gardens,
  roadside sites and vegetation. Meridian is fixed at the shared corner.
  Every chunk selects the closest periodic copy of each feature. The terrain
  plan and all street and sculpture coordinates are shared across the seams.
* The shapes and functions of the 27 districts are authored. Street geometry,
  land use, bridge style, street furniture and plantings vary within them.
  Each district has a unique sculptural model. The near model occupies
  editable 12.5 cm micro cells. Distant 25 cm versions are partitioned at
  actual 16 m brick boundaries, even when a statue crosses four zones.
* A district's activities affect its street layout, lot frontages,
  planting and materials. Roadside structures are selected only after a
  grading and clearance check. Stop variants are assigned in route order.
  Seed 42 has 28 different combinations of use and design. The observatories
  also check a pair of views beyond the deck. The fine tunnel linings use
  the same grade as the road and distribute the ribs over the full bore.
* Paving uses flush micro inlays, with a different motif per district.
  The band sits outside the last pool lip, stair or stone apron. Planters
  and low branches must clear it. Archway has twin piers and a five-metre
  passage under the ribs. Its near and far models leave the same route open.
  Curb cuts at radial walks meet the promenade flush. The openings follow
  the orientation and civic role of the monument, with brass studs at the edge.
  Asphalt shading smooths only the faces of single-cell risers on the
  road surface. The fine road follows the next segment's grade even where
  the crest or trough lies inside a one-metre column. The geometry and
  collision mesh remain stepped. Both movement solvers can negotiate
  two micro cells while grounded in the
  detailed Astra world. They check clearance above and support below.
* Shops, houses, libraries and hotels have enterable rooms. Two-storey
  homes separate cooking and sleeping areas. Open balconies connect to
  the stairs via the central aisle. Rotundas have a full-height dome over
  the telescope. Mills have a flywheel and piping, warehouses have a roller
  line, and both keep an open loading aisle under the overhead hoist.
* Near entrances and interiors take their finish from the stable street,
  door number and district. Canopies, fabrics, lamps and reception fittings
  vary along the street. Keys and mail slots sit behind the inn desk. Small
  cottages use the back corner for a galley when there is no stair. Flower
  boxes hang on the outside of the sill or rail. All of these details use
  local coordinates so a cut through a doorway keeps both halves aligned.
* The original orchard run tables contain X, Y, Z, vertical count and
  palette index as little-endian 16-bit arrays. Main coordinates use eighths
  of a metre. Standard construction blocks are one metre. The two human
  figures use solid cores, quarter-metre shells, eighth-metre facial and
  hand reliefs and density normals for metal highlights.
* Version 7 surface snapshots permit finer faces only within the registered
  v17 landmark volumes. Local and remote streaming share a refinement budget.
  Astra prioritises current demand and uses spare capacity for past views.
  The full base coverage stays resident while walking around the ring.
  On a return visit the local client restores the four entry districts at
  the requested detail. Cached neighbours start at 4, 8, 16, 32 or 64 m
  depending on their distance around the ring and the available budget.
  A missing level falls back to a coarser one. Normal streaming continues
  to refine the terrain after entry.
* When a chunk leaves the near cache, the renderer also releases its
  colour and shadow passes. This includes transparent and micro geometry.
  Retired passes detach their private bind groups and sampler listeners
  from long-lived textures.
  Frame and render groups remain shared with the other chunks.
  A distant mesh can reuse its buffers while fading. The renderer checks
  ownership again after Three finishes releasing the attributes.

## Light and water

* The lake is a visual water surface at Y = 12. High, Ultra and Ultra RT
  render a clipped mirror view in Flat mode. Ring mode and lower tiers use
  sky reflection with animated waves. Excavation does not simulate flow.
* With shadows enabled, Ultra and Ultra RT add a 2048-square depth pass.
  Its 1280 m light-space extent overlaps near shadows from 54 to 88 m.
  The ridge is generated terrain and the cloud field uses procedural noise.

## Rebuild the voxel asset

The generated `engine/src/worldgen/astra63/AstraData.ts` is included. Rebuild only after changing the original orchard model, the section selection or the rasterizer. Use the edited orchard Blender project. The extractor reads evaluated geometry, transforms and material constants. It excludes sky and mountain image layers.

Tested with Blender 5.0 and Python 3.10 with NumPy 2.2.6, SciPy 1.15.3 and Numba 0.63.1. The extraction step uses Blender's own Python.

```sh
MODEL=../llm_reconstruction_test/atomic/astra63_persistent/Astra63_Orchard.blend
MESHES=$(mktemp -d)
blender --background --factory-startup --disable-autoexec "$MODEL" \
  --python-exit-code 1 --python tools/astra63/extract.py -- "$MESHES"
python3 tools/astra63/bake.py "$MESHES" engine/src/worldgen/astra63/AstraData.ts
```

If landmarks move across their current brick boundaries, update `AstraSpec.ts` and its snapshot tests. Refresh the local build and use a fresh browser profile to inspect changes without touching existing saves.

## Check

```sh
node --import ./engine/test/setup.ts --test engine/test/astra63-*.test.ts
node --import ./engine/test/setup.ts tools/astra63/audit.mjs 42 --adjacent
node --import ./client/test/setup.ts --test client/test/astra63-render.test.ts client/test/offline-distribution.test.ts
node --import ./client/test/setup.ts --test client/test/render-object-lifetime.test.ts
ASTRA_WALK_ALL=1 node --import ./client/test/setup.ts --test client/test/astra63-travel.test.ts
npm run check
```

The audit accepts another integer seed. It compares overlapping raster
tiles at both seams, checks doors, stairs, landings, balconies, stops and
sculpture connectivity and samples eleven tracks along every road. It
checks every contact point under the sculptures, the inlay materials and
2.125 m of headroom over each complete band after adding the street
furniture. The optional `--adjacent` scan also compares actual neighbouring cells across
the carriageway. A survey track along the outside of a curve can advance
by several cells in one sample. Only the adjacency scan measures the
single-cell rise. The extended walking test uses published collision
partitions and crosses every join in both directions at 10 to 120 Hz.
This includes the fourteen intersections in Meridian and the fourteen on
intercity roads. A loop can close on the seam itself. The extended test
also circles the centreline and both sides of each mosaic, and crosses
the archway on three lines, in both directions with both physics solvers.

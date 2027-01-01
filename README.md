# EntropyDrop Space

Space uses Node 24.22.1 / npm 10+ with one root lockfile. Node 26.12.1+ on
the 26.x release line is also supported; older unpatched runtimes are excluded:

- `client/`: Three.js browser client and UI (`@entropydrop/space`).
- `engine/`: shared TypeScript physics, voxels, simulation and scripting (`@entropydrop/space-engine`).
- `proto/`: canonical Protobuf definitions; generated TS stays in `engine/src/generated/`.
- `server/`: independent FastAPI/WebSocket service, simulation worker, storage and migrations.
- `tools/`: protocol/API generators and production/development deployment tools.
- `deploy/`: standalone server Dockerfile, backup script and deployment guide.

## Development

### Run the full stack on this computer

From the Space workspace, start the local profile and then open a signed-in test
player from a second terminal. The entry is <http://localhost:5173/space/app/>.
Bookmarks using `127.0.0.1:5173` redirect to this origin so Google sign-in and browser saves share one origin.

```sh
npm run dev:local
# In a second terminal, after "Local Space ready"
npm run dev:local -- play
```

The profile runs the integrated frontend, account gateway, Space API and hosting
worker from the local checkouts. By default it uses unified mode: the account
gateway loads `entropydrop_backend/.env` (your local main-site PostgreSQL,
Redis, S3/CDN and Stripe development config, verified to point at loopback),
while Space keeps its own local `worlds` PostgreSQL and Redis via Docker
Compose so you can test main-site features and Space together on one login at
`http://localhost:5173`. Pass `--isolated` (`npm run dev:local -- --isolated`)
for a completely offline isolated accounts database on port 18436. The gateway
is on port 18084 and the Space service is on 18085. Both development frontends
use port 5173, so stop the active frontend before switching modes.

Local worlds and Market data start empty and persist across restarts. PostgreSQL
and Redis use the `entropydrop-space-local` Compose volumes. The Market objects
and generated development secrets live in `.local/space-local/`. The first
`play` provisions synthetic players in the local account database and opens
Chrome with a regular session. Each player's browser saves persist in a separate
profile under `~/.local/share/entropydrop-space-local/players/`.

To open the main site with a signed-in local test player, run
`npm run dev:local -- login`. It works offline and accepts the same `--player`
option as `play`. Close the player's Chrome window before reopening that profile.

For personal Google sign-in, the local gateway and frontend both use
`GOOGLE_CLIENT_ID` from the environment or the sibling account backend's
development `.env`. Register `http://localhost:5173` as an authorized
JavaScript origin for that web client in Google Auth Platform.

```sh
npm run dev:local -- play --player 2
npm run dev:local -- status
npm run dev:local -- stop
```

Ctrl+C in the launcher terminal also stops the stack. Restart after server or
hosted-runtime edits. The frontend supports hot reload. Local hosting uses half
the available physical cores, rounded down with a minimum of one when a core is
available. A 10-core Mac advertises five slots shared across all worlds. To run
with a smaller budget, stop the stack and start it with
`SPACE_HOSTING_CORE_LIMIT=2 npm run dev:local`. macOS schedules each entity
process and the configured limit controls concurrent hosted entities.

For first-time setup, run `npm ci` here and in the sibling
`entropydrop_frontend/`. Install `server/requirements-dev.txt` in `server/.venv`
and the sibling `entropydrop_backend/requirements.txt` in that checkout's
`venv/`. Start Docker Desktop with Compose v2 and install Chrome for `play`.
With dependencies and the `postgres:15-alpine` and `redis:7-alpine` images on
disk, startup and test-player sign-in work without an internet connection.

### Client development

```sh
npm ci
npm run dev
npm run check
npm run build
```

The development client is served at `/space/app/`; production is served at
`https://space.entropydrop.com/`. Build output is `client/dist/`.
The 3D client requires WebGPU and GPU acceleration in a secure context
(HTTPS or localhost). It reports initialization failures instead of falling
back to WebGL. See the [rendering validation guide](client/src/dev/README.md).
Copy `.env.example` to `.env.local` and set the account API origin and optional
Space API origin. These public Vite settings are read from this workspace root.

For the existing same-origin login flow, install this workspace, then run `npm ci`
and `npm run dev` in the sibling `entropydrop_frontend/`. Its development server
mounts this client. Production publishes Space independently and provides the
main-site login return page at `/space/login`.
The account API-key page consumes explicit client package exports.

Development also provisions the Copper Metropolis world, generated from the
terrain-lab algorithm with terrain generator version 2. Enter it at
`/space/app/?world=copper-metropolis` in the integrated local frontend, or at
`https://space-dev-908123.entropydrop.com/?world=copper-metropolis` on the
private development domain. The natural world is named **Nature**:
`?world=nature` selects its original persistent world.
Copper is also available in production at
`https://space.entropydrop.com/?world=copper-metropolis`; its data is isolated
from the development deployment and from Nature.
Copper has coherent old-town, garden, industrial, terraced, civic and business
districts. Larger floor plates, gently changing neighbourhood heights and occasional
station halls, courtyard complexes, terraced megastructures and sky gates give the
city a varied distant silhouette. Seeded parks include paths, trees and reflecting pools.

Agents discover available worlds through authenticated `GET /space/api/v2/worlds`,
resolve `aether-archipelago`, `nature` or `copper-metropolis` to a backend-specific UUID, and join with
`POST /space/api/v2/worlds/{world}/join`. All entity, terrain and configuration
operations retain that UUID. Entity code reads its current world through
`ctx.world.getInfo()`, and the client copies the current world into its Agent Prompt.
See [the world-selection guide](server/space/agent/worlds.md).

Aether Archipelago is the default world (seed 42, generator version 3),
ported from terrain lab with floating islands, castles, bridges, crystals and
waterfalls. Solid terrain and buildings use 1 m blocks; ornaments use 0.125 m
micro blocks, including emissive details. The spawn is aligned with a major island.
Enter at `/space/app/?world=aether-archipelago` locally or
`https://space-dev-908123.entropydrop.com/?world=aether-archipelago` on the
private development domain. Production is available at
`https://space.entropydrop.com/?world=aether-archipelago`; `default` and an omitted
selector enter Aether. Nature and Copper retain their existing identities and data.

On a loopback Vite server, open `/space/offline/?world=aether-citadels` (v18)
or `/space/offline/?world=atomic-transit` (v19) to try the new layouts.
The original `aether-archipelago` (v3) and `atomic` (v16) selectors keep their
terrain, saved positions, edits and entities. Each layout has its own distant
terrain cache. The published offline build still offers Aether Archipelago,
Nature and Copper Metropolis.

### Headless browser smoke test

```sh
npx playwright install --no-shell chromium
npm run test:e2e
```

Playwright starts its own Vite server on `127.0.0.1:4174` and enters the local
offline Copper fixture without an account. The test requires a working WebGPU
adapter and checks that the game renders a frame and that the backpack opens and
closes. On failure, the terminal lists the screenshot, browser log and trace
under `.local/playwright-results/`. Open the trace with
`npx playwright show-trace <path-to-trace.zip>`. To watch the same test in a
browser window, run `npm run test:e2e -- --headed`. To use an installed Google
Chrome, run
`SPACE_E2E_USE_SYSTEM_CHROME=1 npm run test:e2e`.

### Ultra terrain work counts

For a machine running other tasks, compare deterministic work counts without
timing frames. Run these from the workspace root with no browser or GPU required.

```sh
npm run inspect:ultra
npm run inspect:ultra -- --1m
npm run inspect:ultra -- --ring
npm run inspect:ultra -- --ring --world copper-metropolis --1m
npm run inspect:ultra -- --ring --world copper-metropolis --1m --tier medium
npm run inspect:ultra -- --ring --world aether-archipelago --tier low --mobile
npm run inspect:ultra -- --ring --world nature --1m
```

The default fixture repeats one generated district at all 128 positions for
each of six generators with all source levels down to 2 m (ordinary offline)
or 1 m. The slower `--ring` run generates 128 distinct districts and applies
the client's source selection for three cameras. Choose `--world`
`aether-archipelago` (default), `copper-metropolis` or `nature`.
Both fixtures accept `--tier low|medium|high|ultra` and use desktop presets
by default. Add `--mobile` to measure work with mobile budgets, near radius
and adaptive LOD. The inspector uses matching graphics and terrain tiers.
Mobile Ultra uses High lighting, so it skips the cinematic extension to
the far detail range. Device memory is unspecified in both cases. Desktop Ultra
uses 48 px², 512 MiB of refinements and 256 MiB of geometry. The harness always
uses packed WebGPU geometry and a 720 CSS pixel viewport height.

To avoid regenerating terrain during comparisons, record once to a new
directory, then replay the same inputs using the same Node version.
Use the same `--1m`, `--ring` and `--world` options on both runs. You can
replay one recording at different tiers. A full ring can use several hundred
MiB of local disk space.

```sh
npm run --silent inspect:ultra -- --record .local/ultra-input
npm run --silent inspect:ultra -- --replay .local/ultra-input
```

Compare JSON lines with matching `pose`, `minimum`, `tier`, `deviceClass` and `inputHash`.
In ring mode, `sourceBytes` includes mandatory 64 m coverage (`overviewBytes`)
plus the extra bytes selected under the data budget (`refinementBytes`).
`bricks` counts nonempty selected bricks in
1, 2, 4, 8, 16, 32 and 64 m order. `unmergedFaces` counts selected source
faces and `resident` counts faces after coalescing. `facePlanBytes` measures
the worker's cached span and surface color arrays, counting shared buffers
once. This excludes the original source bytes and JS object overhead.
`arenaBytes` covers allocated face, map and index buffers.
`still`, `turn` and `motion` count faces submitted including padding. The
96-frame turn and moving turn freeze the mesh and near-terrain mask to isolate
visibility. Map bytes count requested GPU buffer updates. A separate 192 m
walk reports repacked faces and worker payload bytes. These counts exclude
asset loading, simulation, presentation and post-processing. They do not
predict a frame rate. See the
[Ultra measurements and limitations](client/docs/reports/performance-ultra-terrain-2026-12-26.md).
The [WebGPU terrain comparison](client/docs/reports/performance-web-lod-2026-12-31.md)
measures image error against a fixed 2 m mesh, GPU throughput and live
frame times across three worlds.

### Offscreen WebGPU and terrain benchmark

Run from the workspace root with a hardware WebGPU adapter and Google Chrome.
Use `--channel chromium` for a Playwright Chromium installation.

```sh
npm run bench:render -- --out .local/aether.json
```

The command starts its own local Vite server and headless browser. Use a fresh
output path for each run. Omit `--out` for just the summary. The JSON includes
raw samples. The PNG suffixes are .0 for the end of the turn, .1 for the final
settled view and .2 for the initial stationary view. The default offline Aether
fixture repeats terrain across 128 zones. Options include `--world nature`,
`--world copper-metropolis`, `--dpr 1`, `--batches 60` and `--steps 48`.

* After loading and settling, the harness freezes streaming and simulation and
  renders to a texture at the canvas resolution. Still and turning runs each
  warm up for 128 frames and measure 120 batches of eight frames by default.
  The turn covers eight complete sinusoidal cycles.
  Each batch waits for WebGPU queue completion. Throughput is total frames
  divided by total batch time. Batch percentiles describe average time per
  frame within each batch. CPU submission and LOD times are sampled per frame.
* GPU pass spans use a separate 120-frame timestamp run when supported.
  Neither display refresh nor timestamp readback paces the throughput loop.
  These numbers exclude presentation, UI, network and normal game simulation.
* The camera then advances 16 m along X per step, rendering and waiting for GPU
  completion each frame. Times cover the first terrain publication, completion
  of pending work and the end of transitions. Each step must settle before the
  next. Worker bytes count transferable buffers, including visibility metadata.
  Resident faces must match the planner after every step.

Each switch isolates a rendering change. The defaults keep the original LOD
thresholds, disable Hi-Z and shadows, and measure at fixed native resolution.

* `--reference-maps` uses one upload span per dirty page. With local updates
  enabled, compare `mapBytes` with `mapSpanBytes` on the same frame or step.
  The latter estimates the single-span cost on that exact worker schedule.
  `mapWrites` counts requested upload ranges, including pending updates.
* `--screen-error` enables Adaptive Terrain Detail. Each 64 m brick compares
  a 4 by 4 grid of surface heights and coverage against the finest available
  mesh. A missing footprint, a full cell of height error or the loss of all
  special material faces keeps the original threshold. Inspect the PNGs for
  changes in silhouettes and distant geometry.
* `--hiz` captures opaque near terrain after 20 stable frames, then tests far
  blocks against a hierarchical maximum-depth buffer. `occluded` counts faces.
  Camera and terrain changes invalidate the capture. Ultra and Ultra RT skip this path.
  Use `--world copper-metropolis --pitch=-0.65` for a view down into the city.
  Use identical pitch in both runs. The default is 0.2 radians.
* `--shadows full` and `--shadows split` both animate a caster. The latter
  reuses a terrain snapshot. Compare `diagnostics.shadows` and draw counts.
* `--gpu-auto` exercises automatic resolution for 100 display frames before
  the fixed-scale runs. The controller periodically samples the union of GPU
  pass intervals and falls back to frame cadence when timing is unavailable.

Compare runs on the same adapter, browser, resolution, fixture and quality.
Alternate builds and repeat runs to check noise. Compare the resident counts
and images alongside the timing and draw counts.

On regular volumetric terrain, the Web LOD worker compares adjacent levels
of each 64 m brick. A change in volume and exposed wall area helps identify
gaps, steps and thin structures. Ultra and Ultra RT can request additional
source detail for these shapes. Other presets use only levels already
available. The worker fits the surfaces to known extents and coalesces
similar flat faces before checking the geometry budget. It caches whole-metre
torus angles in double precision and uses the analytic projection for
fractional corners. Fixed-cell reference draws retain the original faces.

After the camera settles, the renderer tightens the visible set and prepares
a wider CPU list in short slices. The first turn or step can use that list
within 6 m of the original eye. Sustained travel uses a 32 m guard. A change
in direction, projection or near coverage can force fresh visibility tests
before drawing. These view guards govern submissions independently of the
worker's choice of detail.

### First-entry graphics calibration

On first entry the client tests HDR shading, a dense grid of 262,144 bent
voxel faces and CPU voxel processing before preloading terrain. GPU passes
run offscreen in batches, using timestamp queries when valid and synchronized
queue time otherwise. The display refresh rate does not pace these samples.
A very slow shading result can select Low without running the dense grid.

The graphics tier controls lighting, shadows and particles. Display size
and shading speed inform resolution. Geometry and CPU throughput can lower
the terrain tier independently. The table lists desktop and mobile values
in that order. Radius is in chunks, area is in CSS pixels squared and the
two memory budgets are in MiB.

| Terrain tier | Near radius | Area | Source cache | Geometry | Adaptive Terrain Detail |
| --- | --- | --- | --- | --- | --- |
| Low | 6 / 4 | 128 / 160 | 192 / 64 | 64 / 48 | On |
| Medium | 8 / 6 | 80 / 112 | 384 / 128 | 128 / 64 | On |
| High | 10 / 7 | 64 / 80 | 512 / 192 | 192 / 96 | Off |
| Ultra | 12 / 8 | 48 / 64 | 512 / 256 | 256 / 128 | Off |

Reported memory at or below 4 GiB limits quality to Medium and reduces
cache limits. At or below 2 GiB the limit is Low. GPU buffer and texture
limits can also reduce quality. The initial test fills missing preferences
and skips subsequent entries. An interrupted GPU test leaves the next
entry eligible to retry. Use **Settings → Performance → Auto-Detect Graphics
→ Run Test** to replace saved settings with fresh recommendations.

```sh
npm run bench:render -- --profile auto --out .local/first-entry.json
npm run bench:render -- --profile medium --out .local/medium.json
npm run bench:render -- --profile ultra --world nature --pitch=-0.58 --out .local/ultra.json
npm run bench:render -- --profile ultra-rt --world nature --pitch=-0.58 --out .local/ultra-rt.json
```

`--profile auto` uses isolated storage, checks that a second entry skips
calibration and records the timings and chosen settings under `calibration`.
Use `low`, `medium`, `high`, `ultra` or `ultra-rt` to compare preset workloads on the
current adapter. Ultra RT uses Ultra's terrain and resolution settings with
additional [nearby voxel ray tracing](client/README.md#ultra-rt). It is a manual
lighting choice and calibration never selects it automatically. Profile runs
verify the applied settings and exclude manual LOD, shadow, Hi-Z and
automatic resolution overrides.

### Multiplayer test accounts

Use the local account backend virtualenv to create 100 synthetic development
accounts and export sessions for the players you need.

```sh
../entropydrop_backend/venv/bin/python tools/dev_space_accounts.py seed
../entropydrop_backend/venv/bin/python tools/dev_space_accounts.py sessions --count 2
```

The roster is `Space Player 001` through `Space Player 100`. Run `seed` again
to reuse their identities. Each exported session uses the regular account
login and refresh credentials and needs no Google sign-in. Use `--first 41
--count 3` to export players 041 through 043, or `--count 100` for the whole
roster. The ignored `.local/space-test-accounts/` directory holds live credentials.

Give each player a separate Playwright browser context and open the same world
in both. The Mac account API and the Space development API must be running.

```js
const alice = await browser.newPage({ storageState: '.local/space-test-accounts/player-001.json' });
const bob = await browser.newPage({ storageState: '.local/space-test-accounts/player-002.json' });
const world = 'https://space-dev-908123.entropydrop.com/?world=copper-metropolis';
await Promise.all([alice.goto(world), bob.goto(world)]);
```

For the integrated localhost frontend, export with `--local`, use the session
files in `.local/space-test-accounts/localhost/`, and open
`http://localhost:5173/space/app/?world=copper-metropolis`. To admit 100 players
to the same world, set `SPACE_DEV_MAX_ONLINE_PLAYERS=100` on the development
Space API and run the updated client. [Server configuration](server/README.md)

## Space usage metrics

The production web client at `space.entropydrop.com` sends a small set of
events to the same self-hosted Umami site as the main website. The production
build reads `UMAMI_WEBSITE_ID` and `UMAMI_SCRIPT_URL` from the backend's
production environment. It sends only the fixed route `/space/play`, an event
name, the mode, and applicable map, failure or time categories. It never sends
the game URL, player identity, world ID, authorization data, exception text or
game input. Requests omit credentials and referrers.

- `space_ready` records a successful game start after terrain and shader preparation.
- `space_load_failed` distinguishes missing WebGPU, login, unavailable worlds
  and other startup errors.
- `space_play_5m` records five cumulative minutes of visible play.
  `space_play_duration` records a time range when the page exits. The welcome
  screen, modal dialogs, mobile menu, orientation prompt and hidden tabs do
  not count toward play time.

Development, standalone offline copies, tutorials, administration pages and
automated browsers are excluded. The client respects Do Not Track, Global
Privacy Control and the `umami.disabled` preference on the current origin.
The hosted offline page has no analytics network access. It leaves the latest
summary in the tab's session storage, with no identifiers. The main site
consumes and removes it when that tab returns, ignoring summaries older than
30 minutes. Closing the tab before returning loses the offline events.

## Offline build

```sh
npm ci
npm run build:offline
npm run preview:offline
```

The script builds a standalone production client in `dist/offline/`, runs the
production bundle and compiler-worker checks, and verifies that `index.html`
uses relative asset paths with the restrictive offline CSP.
It does not overwrite the online production output in `client/dist/`.

The offline build is served under `/space/offline/` (linked from `/space/intro`)
and bypasses login, queues, APIs and multiplayer. All required
assets are included; a restrictive offline CSP prevents external resource requests.
The default world is Aether Archipelago; `?world=nature` and
`?world=copper-metropolis` select the other included procedural worlds.
Terrain edits, entities, backpack contents and player position persist in browser
storage when available. Clearing browser data removes local saves; export important
backpack items as Protobuf for backup or transfer. Far-terrain server snapshots
are unavailable. Market, publishing, custom skins and Agent Build link to
`https://space.entropydrop.com/` in a new tab; online saves are separate.
Feature links open their corresponding panel or settings tab after online login
once the updated online client is deployed.

| Online feature | Offline behavior | Online destination |
| --- | --- | --- |
| Market browsing, downloads and likes | Replaced with an online invitation; no Market client | `?panel=market` |
| Publish items or color sets | Shows export-and-transfer guidance with an Export Protobuf button; never uploads | `?panel=market` |
| Space API keys, credits and API allowances | Replaced with account guidance; no key or usage requests | `?panel=api-keys` |
| External Agent Build | Replaced with an online invitation | `?panel=agent-build` |
| Entity AI assistant and model API settings | Replaced with guidance; stored model keys are neither loaded nor saved | `?panel=agent-build` |
| Paid entity hosting | Replaced with transfer guidance; hosting handlers cannot be installed | `?panel=hosting` |
| Account character skins | Replaced with online customization guidance | `?panel=character` |
| Multiplayer, shared saves, and server snapshots | Network adapters disabled; graphics settings explain online world features | `?panel=worlds` |

All destinations use `https://space.entropydrop.com/` and open a new tab.
Local editing, script compilation/execution, physics, backpack import/export and
model import remain available. The bundled entityAPI documentation stays readable,
and its online spaceAPI links use the production Space origin. Login, admission,
world API/WebSocket synchronization and administrator monitoring are disabled.

For local testing, use the preview command (or serve `dist/offline/` over localhost).
Opening `index.html` directly through `file://` is unsupported because the client
uses ES modules and workers.

## Contracts

The backpack and Market use one Item concept for static blocks, entities, or both.
An Item reuses an optional `BlockSet` and a list of existing `Entity` trees;
inventory remains v8 and browser-local backpack state is v10. See the
[Item contract and migration rules](proto/README.md#unified-items).

```sh
npm run generate:protobuf
npm run check:protobuf
npm run docs:generate
npm run docs:check
```

Protobuf checks require protoc 33.2.
Python bindings and public Agent copies live in `server/space/`. Verify them with:

```sh
python3 tools/sync_server_contracts.py --check --protobuf
```

See [protocol rules](proto/README.md), [client guide](client/README.md),
[engine guide](engine/README.md), and
[architecture and module boundaries](client/docs/architecture.md).

## Server and development deployment

See [server setup](server/README.md) and [DS development deployment](deploy/README.md).
`npm run check` runs the client/engine gates, builds and tests the hosted runtime,
checks Python contracts, and runs the Python suite. Install the server development
dependencies in `server/.venv`, or set `SPACE_PYTHON` to another Python interpreter.
Use `npm run check:client` or `npm run check:server` for a focused run.
Build the shared runtime with `npm run build:server-runtime`; run server checks from
`server/` with `python -m pytest`. Verify Python bindings and public Agent references:

```sh
python3 tools/sync_server_contracts.py --check --protobuf
```

Space owns world storage, Market objects, API/WebSocket handling, and hosted simulation.
The sibling backend retains login, API keys, authoritative credits and the account RPC.
Production and development Space are built from this repository. The backend's
legacy world implementation has been removed; historical account Alembic revisions
remain intact. Production deployments and CDN uploads must use the 19100 proxy.
See [deployment and rollback](deploy/README.md).
The [production release gates](tools/RELEASING.md) cover staged CDN publication,
legacy entry synchronization, live asset verification and persisted entity checks.

The repository retains the original engine Git history and the new repository's
initial commit. The frontend's client history remains in its original repository.

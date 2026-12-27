import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import { fileURLToPath } from 'node:url';
import { devTrafficFixture } from './tools/dev-traffic-fixture.mjs';
import { compilerWorkerBoundary } from './tools/compiler-worker-boundary.mjs';
import { devTutorialLevel } from './tools/dev-tutorial-level.mjs';

const clientIndexPath = fileURLToPath(new URL('./index.html', import.meta.url));
const clientManifestPath = fileURLToPath(new URL('./public/manifest.webmanifest', import.meta.url));

/** Mount /space/offline/ against live sources during local Vite development. */
function devOfflineRoute() {
  return {
    name: 'dev-offline-route',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const requestUrl = request.url || '/';
        const url = new URL(requestUrl, 'http://vite.local');
        if (url.pathname === '/space/offline') {
          response.statusCode = 307;
          response.setHeader('Location', `/space/offline/${url.search}`);
          response.end();
          return;
        }
        if (url.pathname === '/space/offline/manifest.webmanifest') {
          try {
            response.statusCode = 200;
            response.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            response.end(await readFile(clientManifestPath));
          } catch (error) {
            next(error);
          }
          return;
        }
        if (url.pathname !== '/space/offline/' && url.pathname !== '/space/offline/index.html') {
          next();
          return;
        }
        try {
          const source = (await readFile(clientIndexPath, 'utf8'))
            .replace('Preparing Space…', 'Preparing your offline world…');
          const html = await server.transformIndexHtml(requestUrl, source);
          response.statusCode = 200;
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(html);
        } catch (error) {
          next(error);
        }
      });
    },
  };
}

// Resolve at runtime so a standalone checkout can build with the packaged fallback.
const workshop = new URL('../../entropydrop_frontend/scripts/space-pet.mjs', import.meta.url);

export default defineConfig(async ({ mode }) => {
  const companion = existsSync(workshop) ? (await import(workshop.href)).workshopPetPlugin() : null;
  const env = loadEnv(mode, fileURLToPath(new URL('../', import.meta.url)), 'VITE_');
  const offline = mode === 'offline';
  return {
  plugins: [companion, devTrafficFixture(), devTutorialLevel(), devOfflineRoute(), compilerWorkerBoundary(), ...(offline ? [{
    name: 'offline-distribution',
    transformIndexHtml(html) {
      return html.replace(/(<meta http-equiv="Content-Security-Policy" content=")[^"]+/, `$1${[
        "default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "frame-src 'none'",
        "worker-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "font-src 'self'",
        "img-src 'self' data: blob:", "connect-src 'self' blob:", "object-src 'none'", "base-uri 'none'",
      ].join('; ')}`).replace('Preparing Space…', 'Preparing your offline world…');
    },
  }] : [])],
  base: offline ? './' : process.env.VITE_SPACE_BASE_PATH || env.VITE_SPACE_BASE_PATH || '/space/app/',
  envDir: '..',
  // Only the dedicated build mode can enable the distributable offline entry.
  define: { 'import.meta.env.VITE_SPACE_OFFLINE': JSON.stringify(offline ? '1' : '0') },
  resolve: {
    // The linked engine has its own test dependencies; the browser uses one Three instance.
    dedupe: ['three'],
  },
  server: {
    fs: {
      allow: [
        searchForWorkspaceRoot(process.cwd()),
        fileURLToPath(new URL('../engine', import.meta.url)),
      ],
    },
  },
  build: {
    ...(offline ? { outDir: '../dist/offline', emptyOutDir: true } : {}),
    // Three's minified ESM core is about 600 kB by itself. Application chunks
    // remain below this vendor-aware ceiling and are split by change cadence.
    chunkSizeWarningLimit: 650,
    rollupOptions: {
      output: {
        // Three.js changes independently from most application code. Keeping it
        // in a stable vendor chunk improves repeat-visit and deployment caching
        // while keeping the main application chunk within a reviewable budget.
        manualChunks(id) {
          if (id.includes('/node_modules/three/')) return 'three';
          if (id.includes('/node_modules/react-icons/')) return 'ui-icons';
          if (id.includes('/node_modules/react/')
            || id.includes('/node_modules/react-dom/')
            || id.includes('/node_modules/scheduler/')) return 'react';
          if (id.includes('/node_modules/@bufbuild/protobuf/')) return 'protobuf';
          if (id.includes('/node_modules/@msgpack/msgpack/')) return 'realtime-codec';
          if (id.includes('/node_modules/acorn/')) return 'script-runtime';
          if (/\/bootstrap\/(NetworkSafety|NetworkTraffic|UploadProgress|SpaceAuthSession|SpaceSiteLinks|SpaceFeatures|SpaceStorageNamespace)\.ts$/.test(id)) return 'network-core';
          if (id.endsWith('/engine/contraption/AgentConfig.ts')) return 'agent-config';
          if (id.endsWith('/engine/contraption/AgentChat.ts')
            || id.endsWith('/engine/contraption/BehaviorAgent.ts')) return 'agent';
          if (id.endsWith('/engine/contraption/Blueprints.ts')) return 'blueprints';
          if (id.includes('/components/monitoring/')) return 'admin-monitoring';
          // Both simulation and the script host use these shared data types and input adapters.
          // Keeping it outside either runtime prevents a circular chunk edge.
          if (id.includes('/engine/src/constants/')
            || id.endsWith('/engine/src/voxel/MicroGrid.ts')
            || id.endsWith('/engine/src/voxel/VoxelMaterials.ts')
            || id.endsWith('/engine/src/contraption/EntityInput.ts')
            || id.endsWith('/engine/src/contraption/Decorations.ts')) return 'entity-data';
          // The contract reads this data at module initialization. Keep it out of
          // the runtime chunk, which imports simulation code and creates a cycle.
          if (id.endsWith('/engine/src/scripting/EntityScriptSDK.generated.ts')) return 'script-sdk';
          if (id.includes('/entropydrop_space/engine/src/scripting/')) return 'script-runtime';
          if (/\/entropydrop_space\/engine\/src\/(physics|contraption|simulation|actions|voxel|torus|worldgen|mesher|render)\//.test(id)) return 'world-simulation';
          if (id.includes('/client/src/engine/physics/')
            || id.includes('/client/src/engine/contraption/')
            || id.includes('/client/src/engine/simulation/')
            || id.includes('/client/src/engine/actions/')
            || id.includes('/client/src/engine/voxel/')
            || id.includes('/client/src/engine/torus/')
            || id.includes('/client/src/engine/worldgen/')
            || id.includes('/client/src/engine/mesher/')
            || id.includes('/client/src/engine/render/')
            || id.includes('/client/src/engine/audio/')) return 'world-simulation';
        }
      }
    }
  },
  optimizeDeps: {
    exclude: ['assemblyscript/asc', 'binaryen']
  },
  worker: {
    format: 'es'
  }
};
});

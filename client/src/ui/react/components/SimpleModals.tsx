import {
  mainSiteUrl,
  offlineWorldChoices,
  offlineWorldHref,
  onlinePanelSettingsTab,
  resolveOfflineWorldSlug,
} from '../../../bootstrap/SpaceSiteLinks.ts';
import React from 'react';
import { SpaceAgentInstructions } from './SpaceAgentInstructions.tsx';
import { SPACE_HOSTING_UI_ENABLED, SPACE_LOCAL_SESSION, SPACE_OFFLINE_BUILD, SPACE_TUTORIAL } from '../../../bootstrap/SpaceFeatures.ts';
import { OnlineSpaceNotice } from './OnlineSpaceNotice.tsx';
import { CharacterSkinPreview } from './CharacterSkinPreview.tsx';
import { LIGHTING_PRESETS, LIGHTING_QUALITY_LEVELS } from '../../../engine/render/LightingQuality.ts';
import { formatPerformanceTierLabel } from '../../../engine/render/PerformanceBenchmark.ts';
import type { SpaceApiKeyRecord, SpaceApiUsage } from '../../../bootstrap/SpaceApiKeyClient.ts';
import {
  DISTANT_SURFACE_SETTING_LIMITS,
  type DistantSurfaceLayer,
} from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import { MOBILE_TUTORIAL_NOTICE, spaceUiStore } from '../store/SpaceUiStore.ts';
import { useSpaceUi, useSpaceUiFields } from '../store/useSpaceUi.ts';
import { getAltKeyLabel } from '../../../bootstrap/SpaceBootstrap.ts';
import { THIRD_PERSON_DISTANCE_LIMITS } from '../../../engine/controls/ControlBindings.ts';
import { requestLandscapeOrientationLock } from '../../../engine/controls/MobileInput.ts';

const DISTANT_LOD_CONTROLS: ReadonlyArray<{
  key: keyof typeof DISTANT_SURFACE_SETTING_LIMITS; label: string; description: string; unit: string;
}> = [
  { key: 'subdivisionSizePx2', label: 'Subdivision Size', unit: 'px^2',
    description: 'Move right for finer detail (smaller projected cell area). Geometry and source budgets can limit the result.' },
  { key: 'renderDistanceChunks', label: 'Render Distance', unit: 'Chunks',
    description: 'Far LOD distance, separate from the near AOI. 2048 chunks = 32768 m; the finite torus is not repeated.' },
  { key: 'dataBudgetMiB', label: 'Terrain Detail Cache', unit: 'MiB',
    description: 'Resident source data, up to 1 GiB. Geometry uses additional memory. Turning never evicts terrain.' },
  { key: 'geometryBudgetMiB', label: 'Voxel Geometry Budget', unit: 'MiB',
    description: 'Raise this if actual detail exceeds the target. More detail costs GPU time and memory; CPU copies and transitions use additional memory.' },
  { key: 'textureProxyEdge', label: 'Baked Surface Size', unit: 'm',
    description: 'Maximum size of a merged textured surface. Smaller surfaces follow the curved world more closely.' },
  { key: 'textureProxyDensity', label: 'Baked Texture Detail', unit: 'texels/cell',
    description: 'Higher detail keeps filtered color edges sharper and uses more of the texture cache.' },
  { key: 'textureProxyLodBias', label: 'Proxy Geometry Simplification', unit: 'levels',
    description: '0 keeps the original shape. 1 or 2 uses coarser geometry with detailed colors; silhouettes and small openings can change.' },
  { key: 'textureProxyDistance', label: 'Texture Baking Distance', unit: 'm',
    description: 'Use textured surfaces beyond this distance. Nearby terrain keeps its detailed geometry.' },
  { key: 'textureProxyBudgetMiB', label: 'Baked Texture Cache', unit: 'MiB',
    description: 'Maximum texture pool size. Terrain keeps its original geometry when the cache is full.' },
];

function DistantTerrainDetailStatus({ layer }: { layer?: DistantSurfaceLayer }) {
  const [status, setStatus] = React.useState(() => layer?.getDetailStatus());
  React.useEffect(() => {
    const refresh = () => setStatus(layer?.getDetailStatus());
    refresh();
    const timer = window.setInterval(refresh, 500);
    return () => window.clearInterval(timer);
  }, [layer]);
  if (!status) return null;
  return <div className="settings-desc" id="setting-distant-detail-status" role="status">
    Target {status.requestedAreaPx2} px^2 · Actual {status.effectiveAreaPx2 === null
      ? 'loading' : `${Number(status.effectiveAreaPx2.toFixed(2))} px^2`}
    {status.geometryLimited ? status.volumetric
      ? ' · Limited by Voxel Geometry Budget' : ' · Limited by legacy terrain geometry capacity' : ''}
    {status.sourceLimitedZones > 0
      ? ` · ${status.sourceLimitedZones} districts need finer source data; loading or limited by Terrain Detail Cache` : ''}
  </div>;
}

export function SpaceApiKeysSettings({ offlineFeature = 'api-keys' }: { offlineFeature?: 'api-keys' | 'agent-build' } = {}) {
  return SPACE_LOCAL_SESSION ? <OnlineSpaceNotice feature={offlineFeature} /> : <OnlineSpaceApiKeysSettings />;
}

function OnlineSpaceApiKeysSettings() {
  const client = spaceUiStore.getApiKeyClient();
  const [keys, setKeys] = React.useState<SpaceApiKeyRecord[]>([]);
  const [name, setName] = React.useState('My external agent');
  const worldId = useSpaceUi(state => state.apiWorldId);
  const acknowledgedBatches = useSpaceUi(state => state.worldEditSync.acknowledgedBatches);
  const syncIdle = useSpaceUi(state => state.worldEditSync.pendingBatches === 0 && !state.worldEditSync.sending);
  const usageAcknowledgement = React.useRef(acknowledgedBatches);
  const [usage, setUsage] = React.useState<SpaceApiUsage | null>(null);
  const [usageError, setUsageError] = React.useState('');
  const usageRequestId = React.useRef(0);
  const hostingAvailable = SPACE_HOSTING_UI_ENABLED && usage?.features?.entity_hosting === true;
  const [secret, setSecret] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');

  const load = React.useCallback(async () => {
    if (!client) return;
    try {
      setKeys(await client.list());
      setMessage('');
    } catch (error: any) {
      setMessage(error?.message || 'Could not load API keys.');
    }
  }, [client]);

  React.useEffect(() => {
    void load();
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);

  const loadUsage = React.useCallback(async () => {
    if (!client || !worldId) return;
    const requestId = ++usageRequestId.current;
    try {
      const nextUsage = await client.usage(worldId);
      if (requestId !== usageRequestId.current) return;
      setUsage(nextUsage);
      setUsageError('');
    } catch (error: any) {
      if (requestId !== usageRequestId.current) return;
      setUsageError(error?.message || 'Could not load API allowances.');
    }
  }, [client, worldId]);

  React.useEffect(() => {
    let active = true;
    setUsage(null);
    usageAcknowledgement.current = acknowledgedBatches;
    void loadUsage();
    const refresh = () => { if (active && document.visibilityState === 'visible') void loadUsage(); };
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      usageRequestId.current++;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [loadUsage]);

  React.useEffect(() => {
    // Only confirmed terrain batches trigger a refresh. Coalesce queued bulk
    // batches into one usage request so a fill cannot exhaust its rate limit.
    // Periodic refreshes still cover external builds and other browser tabs.
    if (!syncIdle || usageAcknowledgement.current === acknowledgedBatches) return;
    usageAcknowledgement.current = acknowledgedBatches;
    void loadUsage();
  }, [loadUsage, acknowledgedBatches, syncIdle]);

  const create = async () => {
    if (!client || !name.trim() || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const created = await client.create(name.trim());
      setSecret(created.api_key);
      setName('My external agent');
      await Promise.all([load(), loadUsage()]);
    } catch (error: any) {
      setMessage(error?.message || 'Could not create API key.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (apiKey: SpaceApiKeyRecord) => {
    if (!client || busy) return;
    if (!window.confirm(`Revoke API key “${apiKey.name}”? External agents using it will stop working immediately.`)) return;
    setBusy(true);
    setMessage('');
    try {
      await client.revoke(apiKey.id);
      await Promise.all([load(), loadUsage()]);
    } catch (error: any) {
      setMessage(error?.message || 'Could not revoke API key.');
    } finally {
      setBusy(false);
    }
  };

  if (!client) {
    return <><SpaceAgentInstructions /><div className="settings-api-empty">Sign in and enter online Space to manage API keys.</div></>;
  }

  return (
    <div className="settings-api-keys">
      <SpaceAgentInstructions />
      {usage ? <>
        <div className="settings-api-pricing">
          <div><strong>{usage.credits.toLocaleString()}</strong><span>Credit balance</span></div>
          {hostingAvailable ? <div><strong>{usage.pricing.hosting_credits_per_hour} credit / hour</strong><span>Hosted entity · each</span></div> : null}
          <div><strong>{usage.pricing.entity_create_credits === 0 && usage.pricing.blockset_build_credits === 0 ? 'Free' : `${usage.pricing.entity_create_credits} / ${usage.pricing.blockset_build_credits} credits`}</strong><span>Create entity / build blockset</span></div>
        </div>
        {hostingAvailable ? <p className="settings-desc">Hosting buys one hour when execution starts, then uses prepaid simulation time. Pauses and downtime preserve unused time. A spending budget is required (up to {usage.pricing.hosting_max_budget_credits} credits); prepaid time is used first, and hosting pauses if the next hour cannot be funded.</p> : null}
        <dl className="settings-api-allowances">
          {([
            ['API keys · account', usage.quotas.api_keys, false],
            ['Entities · this world', usage.quotas.entities, false],
            ['Running entities · you', usage.quotas.running_entities, usage.admin_quota_exemptions],
            ['Terrain changes · this UTC hour', usage.quotas.terrain.hour, usage.admin_quota_exemptions],
            ['Terrain changes · today (UTC)', usage.quotas.terrain.day, usage.admin_quota_exemptions],
          ] as const).map(([label, quota, exempt]) => <div key={label}>
            <dt>{label}</dt><dd><strong>{exempt ? 'Unlimited · administrator' : `${quota.remaining.toLocaleString()} remaining`}</strong><span>{exempt ? `${quota.used.toLocaleString()} used · quota exempt` : `${quota.used.toLocaleString()} / ${quota.limit.toLocaleString()} used`}</span></dd>
          </div>)}
          {hostingAvailable && usage.quotas.hosted_entities_world ? <div><dt>Hosted entities · entire world</dt><dd>{usage.quotas.hosted_entities_world.used.toLocaleString()} running</dd></div> : null}
          <div><dt>Entity storage · this world</dt><dd>{(usage.quotas.entity_storage_bytes.used / 1048576).toFixed(1)} MiB used{usage.admin_quota_exemptions ? ' · Unlimited (administrator)' : ` / ${(usage.quotas.entity_storage_bytes.limit / 1048576).toFixed(0)} MiB`}</dd></div>
        </dl>
        <div className="settings-desc">Terrain allowance is shared by manual edits and API builds{hostingAvailable ? ', including hosted scripts' : ''}. Daily reset: {new Date(usage.quotas.terrain.day.reset_at).toLocaleString()}.</div>
        <div className="settings-desc">Build: up to {usage.limits.blockset_blocks_per_build.toLocaleString()} voxels, {usage.limits.terrain_chunks_per_build} chunks and {usage.limits.terrain_zones_per_build} zones per request. Build / create endpoints: {usage.limits.build_requests_per_minute} requests/minute, {usage.limits.build_requests_per_hour}/hour each.{hostingAvailable ? ` Hosting: ${usage.limits.hosted_blocks_per_entity} voxels and ${usage.limits.hosted_components_per_entity} components per entity.` : ''}</div>
        {usage.admin_quota_exemptions ? <div className="settings-desc">Administrator exemptions apply to terrain, entity storage, and running-entity quotas. Other limits still apply.</div> : null}
        <div className="settings-api-refresh"><span className="settings-desc">Updated {new Date(usage.updated_at).toLocaleTimeString()}</span><button className="small-btn" onClick={() => void loadUsage()}>Refresh allowance</button></div>
      </> : <div className="settings-api-empty">{worldId ? 'Loading pricing and allowances…' : 'Enter an online world to view pricing and allowances.'}</div>}
      {usageError ? <div className="settings-api-message" role="status">{usageError} <button className="small-btn" onClick={() => void loadUsage()}>Retry</button></div> : null}
      <div className="settings-section-title">CONNECTED AGENTS &amp; KEYS</div>
      <details>
        <summary>Advanced: create a key manually</summary>
        <div className="settings-api-create">
          <input
            className="settings-api-name"
            value={name}
            maxLength={80}
            aria-label="API key name"
            onChange={event => setName(event.target.value)}
            placeholder="Key name"
          />
          <span className="settings-desc">All Space permissions included</span>
          <button className="small-btn primary" disabled={busy || !name.trim()} onClick={() => void create()}>
            {busy ? 'Working…' : 'Create key'}
          </button>
        </div>
        {secret ? (
          <div className="settings-api-secret">
            <strong>Copy this key now. It will not be shown again.</strong>
            <div className="settings-api-secret-row">
              <input readOnly value={secret} aria-label="New spaceAPI key" onFocus={event => event.currentTarget.select()} />
              <button className="small-btn" onClick={() => {
                if (!navigator.clipboard?.writeText) {
                  setMessage('Clipboard access is unavailable. Select the key and copy it manually.');
                  return;
                }
                void navigator.clipboard.writeText(secret).then(
                  () => setMessage('API key copied.'),
                  () => setMessage('Copy failed. Select the key and copy it manually.'),
                );
              }}>Copy</button>
            </div>
          </div>
        ) : null}
      </details>
      {message ? <div className="settings-api-message" role="status">{message}</div> : null}
      <div className="settings-api-list">
        {keys.length === 0 ? <div className="settings-api-empty">No connections yet. Copy the Agent Prompt above to connect.</div> : keys.map(apiKey => (
          <div className="settings-api-key" key={apiKey.id}>
            <div>
              <div className="settings-api-key-name">{apiKey.name}</div>
              <div className="settings-api-key-meta">
                <code>{apiKey.key_prefix}…</code>
                <span>All Space permissions</span>
                <span>Last used: {apiKey.last_used_at ? new Date(apiKey.last_used_at).toLocaleString() : 'never'}</span>
              </div>
            </div>
            <button className="small-btn settings-api-revoke" disabled={busy} onClick={() => void revoke(apiKey)}>Revoke</button>
          </div>
        ))}
      </div>
    </div>
  );
}

export function GlobalSettingsModal() {
  const state = useSpaceUiFields(
    'activeModal', 'isAdmin', 'currentSkin', 'companion', 'skinWarning', 'fov', 'perspective', 'cameraDistance', 'minimapEnabled', 'hideCodelessEntityHud', 'particlesEnabled', 'lightingQuality', 'shadowsEnabled', 'graphicsBenchmarkRecord', 'graphicsBenchmarkRunning', 'resolutionTargetFps', 'resolutionScale', 'resolutionPixelRatio', 'resolutionScaleMode', 'renderDistance', 'distantSurfaceEnabled', 'distantSurfaceCacheState', 'distantSurfaceSettings', 'worldProjection', 'world', 'musicEnabled', 'effectsEnabled', 'touchControlsPreference', 'touchMode'
  );
  const [tab, setTab] = React.useState<'character' | 'graphics' | 'sound' | 'api'>(() =>
    onlinePanelSettingsTab(typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('panel'))
    || (SPACE_OFFLINE_BUILD && !SPACE_TUTORIAL ? 'graphics' : 'character'));
  const openDialog = React.useCallback((dialog: HTMLDialogElement | null) => {
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  if (state.activeModal !== 'settings') return null;

  const closeSettings = (dialog: HTMLDialogElement | null) => {
    dialog?.close();
    spaceUiStore.closeAllModals(false);
  };

  return (
    <dialog
      id="global-settings-modal"
      aria-labelledby="global-settings-title"
      ref={openDialog}
      onCancel={event => {
        event.preventDefault();
        closeSettings(event.currentTarget);
      }}
      onPointerDown={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
          closeSettings(event.currentTarget);
        }
      }}
      onMouseDown={event => {
        if (event.target !== event.currentTarget) return;
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
          closeSettings(event.currentTarget);
        }
      }}
    >
      <div className="modal-content settings-modal-content">
        <div className="modal-header"><h2 id="global-settings-title">Global Settings</h2><button id="close-global-settings-btn" type="button" className="icon-btn" style={{ width: 28, height: 28, fontSize: 13 }} aria-label="Close settings" title="Close settings (ESC)" onClick={event => closeSettings(event.currentTarget.closest('dialog'))}>✕</button></div>
        <div className="modal-sub">Your character, world preferences, and external API</div>
        <div className="settings-tabs" role="tablist" aria-label="Settings categories">
          {(['character', 'graphics', 'sound', 'api'] as const).map((value, index, tabs) => <button
            key={value} id={`settings-tab-${value}`} role="tab" aria-selected={tab === value}
            aria-controls={`settings-panel-${value}`} tabIndex={tab === value ? 0 : -1}
            className={`settings-tab ${tab === value ? 'active' : ''}`} onClick={() => setTab(value)}
            onKeyDown={event => {
              const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                  : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : null;
              if (next === null) return;
              event.preventDefault();
              setTab(tabs[next]);
              (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
            }}
          >{{ character: 'Character', graphics: 'Graphics', sound: 'Sound', api: 'API' }[value]}</button>)}
          {state.isAdmin ? (
            <button
              type="button"
              className="settings-tab"
              style={{ color: '#34d399', fontWeight: 600 }}
              title="Open Admin System Monitoring"
              onClick={() => spaceUiStore.toggleAdminMonitoring(true)}
            >
              ⚡ System Monitor
            </button>
          ) : null}
        </div>
        <div className="settings-tab-panel" role="tabpanel" id={`settings-panel-${tab}`} aria-labelledby={`settings-tab-${tab}`} tabIndex={0}>
          {tab === 'character' && SPACE_LOCAL_SESSION ? <OnlineSpaceNotice feature="character" /> : null}
          {tab === 'character' && !SPACE_LOCAL_SESSION ? <>
            <section className="settings-section">
              <div className="settings-section-title">SPACE COMPANION</div>
              {state.companion.name ? <div className="settings-label"><bdi>{state.companion.name}</bdi></div> : null}
              <div className="settings-desc">{state.companion.unavailable
                ? 'Your pet could not be loaded. Return to this window to try again.'
                : state.companion.name
                  ? 'Your primary pet follows you. Only you can see it. Return here after changing pets to meet your new companion.'
                  : 'Set a primary pet in My Pets and return here. Even private pets can join you.'}</div>
              <div className="settings-skin-actions">
                <a className="small-btn primary settings-skin-link" href={mainSiteUrl('/pet/mine')}
                  target="_blank" rel="noopener noreferrer">My Pets</a>
              </div>
            </section>
            {state.currentSkin ? <section className="settings-section settings-character-card">
              <div className="settings-section-title">CURRENT SKIN</div>
              <CharacterSkinPreview url={state.currentSkin.url} model={state.currentSkin.model} />
              <div className="settings-label">{state.currentSkin.model === 'slim' ? 'Slim' : 'Strong'} character</div>
              <div className="settings-desc">This is the skin currently in use. Select a skin in Collection, choose Set as My Skin, then reload Space.</div>
              <div className="settings-skin-actions"><a className="small-btn primary settings-skin-link" href={mainSiteUrl('/skin/collection')} target="_blank" rel="noopener noreferrer">Change Skin</a></div>
            </section> : null}
            {state.skinWarning || !state.currentSkin ? (
              <section className="settings-skin-warning" aria-labelledby="settings-skin-warning-title">
                <div className="settings-skin-warning-heading">
                  <span className="settings-skin-warning-icon" aria-hidden="true">!</span>
                  <div>
                    <div id="settings-skin-warning-title" className="settings-skin-warning-title">Set up your character skin</div>
                    <div className="settings-skin-warning-message">{state.skinWarning || 'No character skin is configured, so the default skin is in use.'}</div>
                  </div>
                </div>
                <ol className="settings-skin-steps">
                  <li>Open Collection to upload a skin or choose one you already have.</li>
                  <li>Alternatively, create a new skin on the Generate page.</li>
                  <li>Open the chosen skin's detail page and select <strong>Set as My Skin</strong>.</li>
                  <li>Return to Space and reload to use the new skin.</li>
                </ol>
                <div className="settings-skin-actions">
                  <a className="small-btn primary settings-skin-link" href={mainSiteUrl('/skin/collection')} target="_blank" rel="noopener noreferrer">
                    Open Collection
                  </a>
                  <a className="small-btn settings-skin-link" href={mainSiteUrl('/skin/generate')} target="_blank" rel="noopener noreferrer">
                    Generate a Skin
                  </a>
                </div>
              </section>
            ) : null}
          </> : null}
          {tab === 'graphics' ? <>
            {SPACE_OFFLINE_BUILD && !SPACE_TUTORIAL ? (() => {
              const activeOfflineWorld = resolveOfflineWorldSlug(
                typeof window !== 'undefined' ? new URLSearchParams(window.location?.search || '').get('world') : null,
              );
              return (
                <div className="settings-section">
                  <div className="settings-section-title">OFFLINE WORLDS</div>
                  <div className="settings-row">
                    <div className="settings-label-group">
                      <span className="settings-label">Switch Local World</span>
                      <span className="settings-desc">No login required. Terrain edits, entities, and backpack data stay local to this browser and completely isolated from Space Online.</span>
                    </div>
                    <div className="settings-segmented-control" id="setting-offline-world-group">
                      {offlineWorldChoices().map(choice => (
                        <button
                          key={choice.slug}
                          type="button"
                          className={`segment-btn ${activeOfflineWorld === choice.slug ? 'active' : ''}`}
                          aria-pressed={activeOfflineWorld === choice.slug}
                          onClick={() => {
                            if (activeOfflineWorld === choice.slug) return;
                            window.location.href = offlineWorldHref(choice.slug);
                          }}
                        >
                          {choice.name}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })() : null}
            {SPACE_LOCAL_SESSION && <OnlineSpaceNotice feature="worlds" compact />}
            <div className="settings-section">
              <div className="settings-section-title">CAMERA &amp; VIEW</div>
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Field of View (FOV)</span><span className="settings-desc">Camera lens angle (50° ~ 110°)</span></div>
                <div className="settings-control-group"><input id="setting-fov-slider" className="settings-slider" type="range" min="50" max="110" step="1" value={state.fov} onChange={event => spaceUiStore.setFov(Number(event.target.value))} /><span id="setting-fov-val" className="settings-value-badge">{state.fov}°</span></div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Perspective</span><span className="settings-desc">Cycle First, Third Back, and Third Front views (F3)</span></div>
                <div className="settings-segmented-control" id="setting-perspective-group">
                  {([
                    ['first_person', '1st Person'],
                    ['third_person', '3rd Back'],
                    ['third_person_front', '3rd Front']
                  ] as const).map(([value, label]) => <button key={value} className={`segment-btn ${state.perspective === value ? 'active' : ''}`} onClick={() => spaceUiStore.setPerspective(value)}>{label}</button>)}
                </div>
              </div>
              <div className="settings-row" id="setting-cam-dist-row" style={{ display: state.perspective === 'first_person' ? 'none' : 'flex' }}>
                <div className="settings-label-group"><span className="settings-label">Third Person Distance</span><span className="settings-desc">On-foot distance; auto-fit the entire vehicle bounding box with margin. Scroll to zoom · Shift+Scroll for tools</span></div>
                <div className="settings-control-group"><input id="setting-cam-dist-slider" className="settings-slider" type="range" min={THIRD_PERSON_DISTANCE_LIMITS.min} max={THIRD_PERSON_DISTANCE_LIMITS.max} step="0.5" value={state.cameraDistance} onChange={event => spaceUiStore.setCameraDistance(Number(event.target.value))} /><span id="setting-cam-dist-val" className="settings-value-badge">{state.cameraDistance.toFixed(1)} m</span></div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Touch Controls</span><span className="settings-desc">Virtual joystick, touch look, pinch zoom, and on-screen tool controls{state.touchMode ? ' · active' : ''}</span></div>
                <div className="settings-segmented-control" id="setting-touch-controls-group">
                  {([
                    ['auto', 'Auto'],
                    ['on', 'On'],
                    ['off', 'Off'],
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`segment-btn ${state.touchControlsPreference === value ? 'active' : ''}`}
                      aria-pressed={state.touchControlsPreference === value}
                      onClick={() => spaceUiStore.setTouchControlsPreference(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Minimap</span><span className="settings-desc">Continuously updates nearby terrain and entities · may reduce performance while moving</span></div>
                <div className="settings-segmented-control" id="setting-minimap-group">
                  {([
                    [false, 'Disabled'],
                    [true, 'Enabled']
                  ] as const).map(([value, label]) => (
                    <button
                      key={String(value)}
                      className={`segment-btn ${state.minimapEnabled === value ? 'active' : ''}`}
                      aria-pressed={state.minimapEnabled === value}
                      onClick={() => spaceUiStore.setMinimapEnabled(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <label className="settings-row settings-checkbox-row">
                <span className="settings-label-group">
                  <span className="settings-label" id="setting-hide-codeless-entity-hud-label">Hide HUD for entities without code</span>
                  <span className="settings-desc" id="setting-hide-codeless-entity-hud-desc">Select an entity or aim the Wrench at it to see its name and actions.</span>
                </span>
                <input type="checkbox" id="setting-hide-codeless-entity-hud" checked={state.hideCodelessEntityHud}
                  aria-labelledby="setting-hide-codeless-entity-hud-label" aria-describedby="setting-hide-codeless-entity-hud-desc"
                  onChange={event => spaceUiStore.setHideCodelessEntityHud(event.currentTarget.checked)} />
              </label>
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Screenshot</span><span className="settings-desc">Save the current view as a PNG without HUD, player arms, or tools</span></div>
                <div className="settings-control-group">
                  <button id="setting-screenshot-btn" type="button" className="segment-btn" onClick={() => spaceUiStore.saveScreenshot()}>Save Screenshot</button>
                </div>
              </div>
            </div>
            <div className="settings-section">
              <div className="settings-section-title">PERFORMANCE</div>
              <div className="settings-desc">Quality settings: left for better performance, right for more detail and effects.</div>
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label">Auto-Detect Graphics</span>
                  <span className="settings-desc" id="setting-perf-benchmark-desc" role="status">
                    {state.graphicsBenchmarkRunning
                      ? 'Running GPU and CPU performance test…'
                      : state.graphicsBenchmarkRecord
                        ? `Last test · ${formatPerformanceTierLabel(state.graphicsBenchmarkRecord.tier)} graphics · ${formatPerformanceTierLabel(state.graphicsBenchmarkRecord.terrainTier ?? state.graphicsBenchmarkRecord.tier)} terrain · ${state.graphicsBenchmarkRecord.score}/100. Re-run to apply recommended settings.`
                        : 'Run a short GPU and CPU test to apply recommended rendering defaults for this device.'}
                  </span>
                </div>
                <div className="settings-control-group">
                  <button
                    id="setting-perf-benchmark-btn"
                    type="button"
                    className="segment-btn"
                    aria-describedby="setting-perf-benchmark-desc"
                    disabled={state.graphicsBenchmarkRunning}
                    onClick={() => void spaceUiStore.runGraphicsPerformanceBenchmark({ force: true, overwriteExisting: true, notify: true })}
                  >
                    {state.graphicsBenchmarkRunning ? 'Testing…' : 'Run Test'}
                  </button>
                </div>
              </div>
              {import.meta.env.DEV && <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Frame Diagnostics</span><span className="settings-desc">Temporary render isolation switches, CPU/GPU timing and whole-frame draw counts. Does not edit the world or save preferences.</span></div>
                <button className="segment-btn" onClick={async () => {
                  const { installFrameDiagnostics } = await import('../../../dev/FrameDiagnostics.ts');
                  installFrameDiagnostics((window as any).game);
                  spaceUiStore.toggleGlobalSettingsModal(false);
                }}>Open Frame Profiler</button>
              </div>}
              <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Particle Effects</span><span className="settings-desc">Block-break debris and assembly steam effects</span></div>
                <div className="settings-segmented-control" id="setting-particles-group">
                  {([
                    [false, 'Disabled'],
                    [true, 'Enabled']
                  ] as const).map(([value, label]) => (
                    <button
                      key={String(value)}
                      className={`segment-btn ${state.particlesEnabled === value ? 'active' : ''}`}
                      aria-pressed={state.particlesEnabled === value}
                      onClick={() => spaceUiStore.setParticlesEnabled(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-world-projection-label">Terrain Shape</span>
                  <span className="settings-desc">Render the same terrain as a ring or a flat plane.</span>
                </div>
                <div className="settings-segmented-control" id="setting-world-projection-group" role="group" aria-labelledby="setting-world-projection-label">
                  {([['flat', 'Flat'], ['torus', 'Ring']] as const).map(([value, label]) => (
                    <button key={value} className={`segment-btn ${state.worldProjection === value ? 'active' : ''}`}
                      aria-pressed={state.worldProjection === value} onClick={() => spaceUiStore.setWorldProjection(value)}>{label}</button>
                  ))}
                </div>
              </div>
              <div className="settings-row settings-lighting-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-lighting-label">Lighting Quality</span>
                  <span className="settings-desc" id="setting-lighting-description" aria-live="polite">
                    {LIGHTING_PRESETS[state.lightingQuality].description}
                  </span>
                </div>
                <div
                  className="settings-segmented-control settings-lighting-control"
                  id="setting-lighting-quality-group"
                  role="group"
                  aria-labelledby="setting-lighting-label"
                  aria-describedby="setting-lighting-description"
                >
                  {LIGHTING_QUALITY_LEVELS.map(quality => (
                    <button
                      key={quality}
                      className={`segment-btn ${state.lightingQuality === quality ? 'active' : ''}`}
                      aria-pressed={state.lightingQuality === quality}
                      title={LIGHTING_PRESETS[quality].description}
                      onClick={() => spaceUiStore.setLightingQuality(quality)}
                    >
                      {LIGHTING_PRESETS[quality].label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label">Shadows</span>
                  <span className="settings-desc">{state.lightingQuality === 'low'
                    ? 'Paused at Low lighting quality · select Medium or higher to use shadows'
                    : 'Render real-time sunlight shadows'}</span>
                </div>
                <div className="settings-segmented-control" id="setting-shadows-group">
                  {([
                    [false, 'Disabled'],
                    [true, 'Enabled']
                  ] as const).map(([value, label]) => (
                    <button
                      key={String(value)}
                      className={`segment-btn ${state.shadowsEnabled === value ? 'active' : ''}`}
                      disabled={state.lightingQuality === 'low'}
                      aria-pressed={state.shadowsEnabled === value}
                      onClick={() => spaceUiStore.setShadowsEnabled(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row settings-resolution-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-resolution-label">Render Resolution</span>
                  <span className="settings-desc" id="setting-resolution-description">Lower resolution improves performance. Default: 1×.</span>
                </div>
                <div className="settings-segmented-control settings-resolution-control" id="setting-resolution-group" role="group" aria-labelledby="setting-resolution-label" aria-describedby="setting-resolution-description">
                  {([
                    ['0.25', '0.25×'],
                    ['0.5', '0.5×'],
                    ['1', '1×']
                  ] as const).map(([value, label]) => (
                    <button
                      key={value}
                      className={`segment-btn ${state.resolutionScaleMode === value ? 'active' : ''}`}
                      aria-pressed={state.resolutionScaleMode === value}
                      onClick={() => spaceUiStore.setResolutionScale(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {!SPACE_TUTORIAL && <div className="settings-row">
                <div className="settings-label-group"><span className="settings-label">Near Terrain AOI</span><span className="settings-desc">Detailed chunk radius (4 ~ 16), within the synchronized AOI. Z is capped at 6 chunks.</span></div>
                <div className="settings-control-group"><input id="setting-render-dist-slider" className="settings-slider" type="range" min="4" max="16" step="1" value={state.renderDistance} onChange={event => spaceUiStore.setRenderDistance(Number(event.target.value))} /><span id="setting-render-dist-val" className="settings-value-badge">{state.renderDistance} Chunks</span></div>
              </div>}
            </div>
            {!SPACE_TUTORIAL && <div className="settings-section">
              <div className="settings-section-title">
                DISTANT TERRAIN LOD
              </div>
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-distant-enabled-label">Distant Terrain &amp; LOD</span>
                  <span className="settings-desc" id="setting-distant-enabled-description">Show distant terrain, structures and their LOD. Your selection is saved and stays active regardless of frame rate.</span>
                </div>
                <div className="settings-segmented-control" id="setting-distant-enabled-group" role="group" aria-labelledby="setting-distant-enabled-label" aria-describedby="setting-distant-enabled-description">
                  {([
                    [false, 'Disabled'],
                    [true, 'Enabled']
                  ] as const).map(([value, label]) => (
                    <button
                      key={String(value)}
                      className={`segment-btn ${state.distantSurfaceEnabled === value ? 'active' : ''}`}
                      aria-pressed={state.distantSurfaceEnabled === value}
                      onClick={() => spaceUiStore.setDistantSurfaceEnabled(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-torus-backface-label">Torus Backface Culling</span>
                  <span className="settings-desc" id="setting-torus-backface-description">On hides far terrain facing away from the camera in Ring mode and may expose gaps. Off keeps all terrain and is the default.</span>
                </div>
                <div className="settings-segmented-control" id="setting-torus-backface-group" role="group" aria-labelledby="setting-torus-backface-label" aria-describedby="setting-torus-backface-description">
                  {([[true, 'On'], [false, 'Off']] as const).map(([value, label]) => (
                    <button key={String(value)}
                      className={`segment-btn ${state.distantSurfaceSettings.torusBackfaceCulling === value ? 'active' : ''}`}
                      aria-pressed={state.distantSurfaceSettings.torusBackfaceCulling === value}
                      onClick={() => spaceUiStore.setDistantSurfaceSetting('torusBackfaceCulling', value)}
                    >{label}</button>
                  ))}
                </div>
              </div>
              {([
                ['adaptiveLod', 'Adaptive Terrain Detail', 'Simplify smooth terrain at a distance. Keep the original detail threshold for ridges, gaps and lighting changes.', 'Off', 'On'],
                ['textureProxyEnabled', 'Baked Distant Surfaces', 'Reduce distant geometry with textures. Off is recommended; performance depends on terrain and GPU. Changes prepare in the background.', 'Off', 'On'],
                ['textureProxyLinear', 'Baked Texture Filtering', 'Sharp preserves voxel color edges. Smooth softens color transitions at distance.', 'Sharp', 'Smooth'],
              ] as const).map(([key, label, description, off, on]) => <div className="settings-row" key={key}>
                <div className="settings-label-group"><span className="settings-label" id={`setting-${key}-label`}>{label}</span>
                  <span className="settings-desc">{description}</span></div>
                <div className="settings-segmented-control" role="group" aria-labelledby={`setting-${key}-label`}>
                  {([false, true] as const).map(value => <button key={String(value)}
                    className={`segment-btn ${state.distantSurfaceSettings[key] === value ? 'active' : ''}`}
                    aria-pressed={state.distantSurfaceSettings[key] === value}
                    onClick={() => spaceUiStore.setDistantSurfaceSetting(key, value)}>{value ? on : off}</button>)}
                </div>
              </div>)}
              {state.distantSurfaceSettings.textureProxyEnabled && <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label" id="setting-texture-batching-label">Proxy Batching</span>
                  <span className="settings-desc">Balanced uses more memory to reduce draw calls. Maximum also shares texture shading across all far faces; fewer draws can still cost frame rate.</span>
                </div>
                <div className="settings-segmented-control" role="group" aria-labelledby="setting-texture-batching-label">
                  {([[0, 'Memory Saver'], [1, 'Balanced'], [2, 'Maximum']] as const).map(([value, label]) => <button key={value}
                    className={`segment-btn ${state.distantSurfaceSettings.textureProxyBatching === value ? 'active' : ''}`}
                    aria-pressed={state.distantSurfaceSettings.textureProxyBatching === value}
                    onClick={() => spaceUiStore.setDistantSurfaceSetting('textureProxyBatching', value)}>{label}</button>)}
                </div>
              </div>}
              {DISTANT_LOD_CONTROLS.filter(({key}) => !key.startsWith('textureProxy') || state.distantSurfaceSettings.textureProxyEnabled).map(({ key, label, description, unit }) => {
                const limits = DISTANT_SURFACE_SETTING_LIMITS[key];
                return <div className="settings-row" key={key}>
                  <div className="settings-label-group">
                    <span className="settings-label">{label}</span>
                    <span className="settings-desc">{description}</span>
                  </div>
                  <div className="settings-control-group">
                    <input id={`setting-${key}-slider`} aria-label={label}
                      aria-valuetext={`${state.distantSurfaceSettings[key]} ${unit}`}
                      className="settings-slider" type="range" min={limits.min} max={limits.max}
                      step={limits.step} value={key === 'subdivisionSizePx2'
                        ? limits.max + limits.min - state.distantSurfaceSettings[key] : state.distantSurfaceSettings[key]}
                      onChange={event => spaceUiStore.setDistantSurfaceSetting(key, key === 'subdivisionSizePx2'
                        ? limits.max + limits.min - Number(event.target.value) : Number(event.target.value))} />
                    <span className="settings-value-badge">{state.distantSurfaceSettings[key]} {unit}</span>
                  </div>
                </div>;
              })}
              {state.distantSurfaceEnabled && <DistantTerrainDetailStatus layer={state.world?.distantSurface} />}
              {state.distantSurfaceCacheState !== 'unavailable' && <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-label">Terrain Snapshot Cache</span>
                  <span className="settings-desc" id="setting-terrain-snapshot-cache-description">
                    Clear this world's local terrain snapshots. They download again while distant terrain is enabled.
                  </span>
                </div>
                <button type="button" className="small-btn"
                  aria-describedby="setting-terrain-snapshot-cache-description"
                  disabled={state.distantSurfaceCacheState === 'clearing'}
                  onClick={() => void spaceUiStore.clearDistantSurfaceCache()}>
                  {state.distantSurfaceCacheState === 'clearing' ? 'Clearing…' : 'Clear Local Snapshots'}
                </button>
              </div>}
              <div className="settings-row">
                <div className="settings-label-group">
                  <span className="settings-desc">Automatic surface detail · solid terrain connections · persistent distant structures</span>
                </div>
                <button className="small-btn" onClick={() => spaceUiStore.resetDistantSurfaceSettings()}>
                  Reset Recommended
                </button>
              </div>
            </div>}
          </> : null}
          {tab === 'sound' ? <div className="settings-section">
            <div className="settings-section-title">AUDIO &amp; SOUND</div>
            <div className="settings-row">
              <div className="settings-label-group"><span className="settings-label">Background Music</span><span className="settings-desc">Play the Space soundtrack; enabled by default</span></div>
              <div className="settings-segmented-control" id="setting-music-group">
                {([
                  [false, 'Off'],
                  [true, 'On']
                ] as const).map(([value, label]) => (
                  <button
                    key={String(value)}
                    className={`segment-btn ${state.musicEnabled === value ? 'active' : ''}`}
                    onClick={() => spaceUiStore.setMusicEnabled(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="settings-row">
              <div className="settings-label-group"><span className="settings-label">Sound Effects</span><span className="settings-desc">Block, tool, mechanical, and physics sounds</span></div>
              <div className="settings-segmented-control" id="setting-effects-group">
                {([
                  [false, 'Off'],
                  [true, 'On']
                ] as const).map(([value, label]) => (
                  <button
                    key={String(value)}
                    className={`segment-btn ${state.effectsEnabled === value ? 'active' : ''}`}
                    onClick={() => spaceUiStore.setEffectsEnabled(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
            : null}
          {tab === 'api' ? <div className="settings-section">
            <div className="settings-section-title">spaceAPI · AGENT ACCESS</div>
            {!SPACE_LOCAL_SESSION && <div className="settings-desc">All API keys include full Space permissions: read your position, create and edit your entities, start/stop them, and build blocksets in worlds you can access.{SPACE_HOSTING_UI_ENABLED ? ' Hosted entity execution is also available.' : ''} Existing keys have the same full access. Keep them secret and revoke unused keys.</div>}
            <SpaceApiKeysSettings />
          </div> : null}
        </div>
      </div>
    </dialog>
  );
}

export function PauseScreen() {
  const { hasStarted, activeModal, isAdmin, touchMode } = useSpaceUiFields(
    'hasStarted', 'activeModal', 'isAdmin', 'touchMode',
  );
  const [tutorialPcNotice, setTutorialPcNotice] = React.useState(false);
  const altLabel = getAltKeyLabel();
  const visible = !hasStarted || activeModal === 'help';
  React.useEffect(() => {
    if (!visible || !touchMode) setTutorialPcNotice(false);
  }, [visible, touchMode]);

  return (
    <div
      id="pause-screen"
      className={visible ? '' : 'hidden'}
      onPointerDown={event => {
        if (event.target === event.currentTarget && hasStarted) {
          spaceUiStore.toggleHelpModal(false);
        }
      }}
      onMouseDown={event => {
        if (event.target === event.currentTarget && hasStarted) {
          spaceUiStore.toggleHelpModal(false);
        }
      }}
    >
      <div className="hero-box" style={{ position: 'relative' }}>
        {hasStarted ? (
          <button
            id="close-help-btn"
            type="button"
            className="icon-btn"
            style={{ position: 'absolute', top: 16, right: 16, width: 28, height: 28, fontSize: 13 }}
            aria-label="Close help"
            title="Close (ESC)"
            onClick={() => spaceUiStore.toggleHelpModal(false)}
          >
            ✕
          </button>
        ) : null}
        {!touchMode ? <div className="hero-block-icon" aria-hidden="true">■</div> : null}
        <h1 className="game-logo">EntropyDrop · Space <span className="game-logo-beta">{SPACE_TUTORIAL ? 'TUTORIAL' : SPACE_LOCAL_SESSION ? 'OFFLINE' : 'BETA'}</span></h1>
        {touchMode ? (
          <ul className="controls-guide" tabIndex={0} aria-label="Touch controls">
            <li><kbd className="key-badge">Joystick</kbd> Move or drive · push all the way forward to sprint</li>
            <li><kbd className="key-badge">LMB / RMB</kbd> Primary &amp; secondary tool actions · adapt automatically to the selected tool</li>
            <li><kbd className="key-badge">SPACE</kbd> Jump / ascend · double-tap SPACE to toggle flight</li>
            <li><kbd className="key-badge">Tap / Drag World</kbd> Tap screen for LMB · drag to look around · <kbd className="key-badge">2-Finger Pinch</kbd> Zoom 3rd person or Wrench distance</li>
            <li><kbd className="key-badge">Hotbar</kbd> Switch tools at the bottom · tap the active tool again to open Palette, Backpack strip, or Shapes</li>
            <li><kbd className="key-badge">3D Arrows</kbd> Drag visible X / Y / Z arrows directly with your finger</li>
            <li><kbd className="key-badge">Top-Right ≡</kbd> Fly, Descend, Camera View, Drive, Backpack, Tool Actions, Navigation, Minimap, World Status, and Settings · Entity coding &amp; Tutorial are recommended on PC</li>
          </ul>
        ) : (
          <ul className="controls-guide" tabIndex={0} aria-label="Controls">
            <li><kbd className="key-badge">W</kbd><kbd className="key-badge">A</kbd><kbd className="key-badge">S</kbd><kbd className="key-badge">D</kbd> Move / Drive</li>
            <li><kbd className="key-badge">Space</kbd> Jump / Ascend</li>
            <li><kbd className="key-badge">Space ×2</kbd> Toggle flight · Land to stop flying</li>
            <li><kbd className="key-badge">Shift</kbd> Descend (while flying) · <kbd className="key-badge">Ctrl</kbd> Sprint / Fly faster</li>
            <li><kbd className="key-badge">{altLabel}+1-9</kbd> Palette color · <kbd className="key-badge">I</kbd> Set color</li>
            <li><kbd className="key-badge">B</kbd> Backpack / Color sets</li>
            <li><kbd className="key-badge">1</kbd> Selector: select region · Arrows rotate · Tab standard/micro blocks · R copy · X cut</li>
            <li><kbd className="key-badge">2</kbd> Hammer: LMB preview · Drag XYZ on the current STD/MICRO grid · Enter build / attach · RMB cancel · Arrows rotate · T text · Tab standard/micro positioning</li>
            <li><kbd className="key-badge">3</kbd> Wrench: drag pivot axes to move · drag arrows to rotate · hold to lift the entity · double LMB start/stop code · RMB menu</li>
            <li><kbd className="key-badge">4</kbd> Shovel: remove / place 1m blocks</li>
            <li><kbd className="key-badge">5</kbd> Spoon: micro-carve 8x8x8</li>
            <li><kbd className="key-badge">6</kbd> Brush: paint / right-click 2-point dye · Tab micro/standard</li>
            <li><kbd className="key-badge">7</kbd> Modeling: LMB select / drag · RMB add / draw size · R copy · Del delete · right panel: properties</li>
            <li><kbd className="key-badge">Shift+Click</kbd> Multi-select component blocks</li>
            <li><kbd className="key-badge">C</kbd> Entity editor</li>
            <li><kbd className="key-badge">G</kbd> Assemble dynamic contraption / sub-contraption · <kbd className="key-badge">H</kbd> Assemble kinematic contraption · <kbd className="key-badge">J</kbd> Disassemble entity to terrain (nearest grid)</li>
            <li><kbd className="key-badge">V</kbd> Mount / leave entity seat</li>
            <li><kbd className="key-badge">F</kbd> Fill selection</li>
            <li><kbd className="key-badge">F3</kbd> Cycle 1st / 3rd Back / 3rd Front</li>
            <li><kbd className="key-badge">ESC</kbd> Settings / release cursor</li>
          </ul>
        )}
        <div className="hero-actions">
          <button
            id="start-btn"
            type="button"
            className="start-btn"
            onClick={() => {
              if (touchMode) void requestLandscapeOrientationLock();
              if (!hasStarted) {
                spaceUiStore.startGame();
              } else {
                spaceUiStore.toggleHelpModal(false);
              }
            }}
          >
            {hasStarted ? 'Resume' : 'Play'}
          </button>
          <button
            id="tutorial-btn"
            type="button"
            className={`tutorial-btn${touchMode && !SPACE_TUTORIAL ? ' is-pc-only' : ''}`}
            title={SPACE_TUTORIAL ? 'Leave tutorial' : touchMode ? MOBILE_TUTORIAL_NOTICE : 'Open tutorial in a new tab'}
            aria-label={SPACE_TUTORIAL ? 'Leave tutorial' : touchMode ? 'Tutorial (recommended on PC)' : 'Open tutorial in a new tab'}
            onClick={() => {
              if (touchMode && !SPACE_TUTORIAL) {
                setTutorialPcNotice(true);
                return;
              }
              void spaceUiStore.navigateTutorial(!SPACE_TUTORIAL);
            }}
          >
            {SPACE_TUTORIAL ? 'Leave tutorial' : touchMode ? 'Tutorial (PC)' : 'Tutorial'}
          </button>
          {isAdmin ? (
            <button
              type="button"
              className="start-btn"
              style={{
                background: '#18181b',
                color: '#38bdf8',
                borderColor: '#000',
                boxShadow: '4px 4px 0px #000',
              }}
              onClick={() => {
                if (hasStarted) spaceUiStore.toggleHelpModal(false);
                spaceUiStore.toggleAdminMonitoring(true);
              }}
            >
              ⚡ System Monitor
            </button>
          ) : null}
        </div>
        {touchMode && (tutorialPcNotice || SPACE_TUTORIAL) ? (
          <p id="mobile-tutorial-notice" className="hero-pc-notice" role="status">
            {MOBILE_TUTORIAL_NOTICE}
          </p>
        ) : null}
      </div>
    </div>
  );
}

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import type { IconType } from 'react-icons';
import { FaPlay, FaStop, FaUndo } from 'react-icons/fa';
import {
  LiaCheckSolid, LiaCodeSolid, LiaCopySolid, LiaCutSolid, LiaEllipsisHSolid,
  LiaHourglassHalfSolid, LiaIdCardSolid, LiaLockSolid, LiaObjectUngroupSolid, LiaPauseSolid,
  LiaServerSolid, LiaTimesSolid, LiaTrashAltSolid, LiaVectorSquareSolid
} from 'react-icons/lia';
import { SPACE_HOSTING_UI_ENABLED, SPACE_LOCAL_SESSION, SPACE_TUTORIAL } from '../../../bootstrap/SpaceFeatures.ts';
import { OnlineSpaceNotice } from './OnlineSpaceNotice.tsx';
import { MOBILE_CODE_EDITOR_NOTICE, spaceUiStore, hostingAvailabilityMessage } from '../store/SpaceUiStore.ts';
import { useSpaceUiFields } from '../store/useSpaceUi.ts';
import { entityDisplayName, entityRunStatus, EntityNameplateProjector, EntityNameplateAimHighlighter } from '../utils/entityNameplate.ts';
import { HammerPlacementHudProjector } from '../utils/hammerPlacementHud.ts';
import { selectorMenuPosition } from '../utils/selectorMenuPosition.ts';

const statusIcons = { play: FaPlay, stop: FaStop, pause: LiaPauseSolid, waiting: LiaHourglassHalfSolid };

function EntityStatusBadge({ status, compact = true, showCaption = true, nameplate = false, canControl = true, onToggle, entityId }:
  { status: ReturnType<typeof entityRunStatus>; compact?: boolean; showCaption?: boolean; nameplate?: boolean; canControl?: boolean; onToggle?: () => void; entityId?: string }) {
  const caption = compact ? status.caption : status.text;
  const isRunning = status.running;
  const isInteractive = canControl && !!onToggle;
  const actionTitle = isInteractive
    ? (isRunning ? 'Running · Click to stop' : 'Stopped · Click to start')
    : (!canControl ? `${status.text} · read only` : status.text);
  return <span className={['entity-run-status', status.tone, isInteractive && 'is-clickable'].filter(Boolean).join(' ')} role="img" aria-label={status.text} title={actionTitle}
    onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
    onMouseUp={event => event.stopPropagation()}
    onClick={event => {
      event.stopPropagation();
      if (isInteractive) {
        event.preventDefault();
        onToggle();
      }
    }}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
    {status.tone === 'hosted' && <LiaServerSolid size={16} aria-hidden="true" />}
    <button
      type="button"
      tabIndex={-1}
      className={`entity-playback-icon ${status.icon} ${isRunning ? 'running' : 'stopped'}`}
      data-entity-nameplate-control={nameplate ? 'playback' : undefined}
      data-entity-playback-id={nameplate && entityId ? entityId : undefined}
      disabled={!canControl}
      aria-label={actionTitle}
      title={actionTitle}
      onClick={event => {
        event.stopPropagation();
        if (isInteractive) {
          event.preventDefault();
          onToggle();
        }
      }}
    >
      <span className={`entity-status-dot ${isRunning ? 'running' : 'stopped'}`} aria-hidden="true" />
    </button>
    {showCaption && caption && <span className="entity-run-caption">{caption}</span>}
  </span>;
}

function EntityActionButton({ label, caption = label, icon: Icon, title = label, ...props }:
  { label: string; caption?: string; icon: IconType } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} type="button" role="menuitem" aria-label={label} title={title}>
    <Icon size={18} aria-hidden="true" />
    <span>{caption}</span>
  </button>;
}

export function EntityNameplates() {
  const { contraptions, sceneRenderer, hasStarted, activeModal, apiDocsOpen, controller, entityLabels, hammerPlacement } = useSpaceUiFields(
    'contraptions', 'sceneRenderer', 'hasStarted', 'activeModal', 'apiDocsOpen', 'controller', 'entityLabels', 'hammerPlacement');
  const rootRef = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<any, HTMLDivElement>());
  const hammerHudRef = useRef<HTMLDivElement>(null);
  const hammerHudSizeRef = useRef({ width: 0, height: 0 });
  const hidden = !hasStarted || !!activeModal || apiDocsOpen;
  useEffect(() => {
    const element = hammerHudRef.current;
    if (!element || !hammerPlacement.active || hidden) {
      hammerHudSizeRef.current = { width: 0, height: 0 };
      return;
    }
    const updateSize = () => {
      if (element.offsetWidth > 0 && element.offsetHeight > 0) {
        hammerHudSizeRef.current = { width: element.offsetWidth, height: element.offsetHeight };
      }
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hammerPlacement.active, hammerPlacement.itemName, hammerPlacement.targetName, hammerPlacement.targetUnavailable, hidden]);
  useEffect(() => {
    if (!sceneRenderer?.subscribeWorldOverlay || hidden) return;
    const projector = new EntityNameplateProjector();
    const hammerProjector = new HammerPlacementHudProjector();
    const highlighter = new EntityNameplateAimHighlighter();
    const unsubscribe = sceneRenderer.subscribeWorldOverlay((camera: any) => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const active = new Set(contraptions?.contraptions || []);
      for (const [entity, element] of elements.current) {
        const position = active.has(entity) ? projector.project(entity, camera, viewport) : null;
        element.style.display = position ? '' : 'none';
        if (!position) continue;
        element.style.left = `${position.x}px`;
        element.style.top = `${position.y}px`;
        element.style.zIndex = String(Math.round((1 - position.depth) * 1000));
      }
      const hammerElement = hammerHudRef.current;
      if (hammerElement) {
        const anchorInfo = controller?.hammerPlacement?.getHudAnchor?.();
        if (!anchorInfo) {
          hammerElement.style.display = 'none';
        } else {
          hammerElement.style.display = '';
          if (hammerHudSizeRef.current.width === 0 && hammerElement.offsetWidth > 0) {
            hammerHudSizeRef.current = { width: hammerElement.offsetWidth, height: hammerElement.offsetHeight };
          }
          const position = hammerProjector.project(anchorInfo.anchor, anchorInfo.center, camera, viewport, hammerHudSizeRef.current);
          hammerElement.style.display = position ? '' : 'none';
          if (position) {
            hammerElement.style.left = `${position.x}px`;
            hammerElement.style.top = `${position.y}px`;
            hammerElement.style.zIndex = String(2000 + Math.round((1 - position.depth) * 1000));
            hammerElement.classList.toggle('is-docked', position.docked);
          }
        }
      }
      // Pointer lock hides the OS cursor; CSS :hover alone cannot track aim.
      // Hit-test once, after all projected labels have moved for this frame.
      // Touch mode keeps nameplates directly tappable without pointer-lock gating.
      const root = rootRef.current;
      if (root) {
        const state = spaceUiStore.getSnapshot();
        const pointerLockedDesktop = !state.touchMode
          && !!(controller?.isLocked || state.pointerLocked || document.pointerLockElement);
        highlighter.update(root, pointerLockedDesktop, viewport,
          !!(state.activeModal || state.apiDocsOpen || state.entityContextMenu || state.selectorContextMenu
            || controller?.hammerPlacement?.isDragging));
      }
    });
    return () => { unsubscribe(); highlighter.clear(rootRef.current); };
  }, [sceneRenderer, contraptions, hidden, controller]);
  if (hidden) return null;
  return <div id="entity-nameplates" className="entity-nameplates" ref={rootRef}>
    {entityLabels.map(({ entity, status, name, canControl, canEdit, hasCode, brief }) => {
      const id = String(entity.publicId || entity.id);
      const codeTitle = status.errorNodeId
        ? `Compile error · ${entity.getComponentName?.(status.errorNodeId) || status.errorNodeId}` : 'Add code';
      const showCode = !!status.errorNodeId || (!hasCode && !status.running && canEdit);
      const open = (event: React.MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        spaceUiStore.showEntityContextMenu(entity, { x: rect.left + rect.width / 2, y: rect.bottom + 8 });
      };
      return <div key={id} className={brief ? 'entity-nameplate is-assembled' : 'entity-nameplate'} style={{ display: 'none' }}
        ref={element => { if (element) elements.current.set(entity, element); else elements.current.delete(entity); }}>
        {!brief && showCode && <button type="button" tabIndex={-1}
          className={`entity-menu-trigger entity-code-trigger${status.errorNodeId ? ' has-error' : ''}`}
          data-entity-code-id={id} data-entity-nameplate-control="code" disabled={!canEdit}
          aria-label={codeTitle} title={codeTitle}
          onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
          onMouseUp={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); spaceUiStore.openEntityCodeFromHud(entity); }}>
          <LiaCodeSolid size={18} aria-hidden="true" />
          {status.errorNodeId && <span>Compile error</span>}
        </button>}
        {!status.errorNodeId && (hasCode || status.running) && <EntityStatusBadge
          status={status}
          showCaption={status.tone !== 'running'}
          nameplate
          canControl={canControl}
          entityId={id}
          onToggle={() => void spaceUiStore.toggleEntityRun(entity)}
        />}
        <div className="entity-nameplate-labels">
          <span className="entity-nameplate-name" title={name}>{name}</span>
          {status.tone === 'running' && <span className="entity-nameplate-executor" title={`Executor: ${status.caption}`}>{status.caption}</span>}
        </div>
        {status.tone === 'running' && !canControl && <LiaLockSolid size={15} role="img" aria-label={`In use by ${status.caption}`} />}
        {!brief && <button type="button" tabIndex={-1} className="entity-menu-trigger" data-entity-menu-id={id} data-entity-nameplate-control="menu"
          aria-label={`Entity actions: ${name}`} title="Entity actions · works with any tool"
          onMouseDown={event => { event.stopPropagation(); event.preventDefault(); }}
          onMouseUp={event => event.stopPropagation()} onClick={open} onContextMenu={open}><LiaEllipsisHSolid size={22} aria-hidden="true" /></button>}
      </div>;
    })}
    {hammerPlacement.active && <div
      id="hammer-placement-hud"
      ref={hammerHudRef}
      className={`entity-nameplate hammer-placement-hud${hammerPlacement.targetUnavailable ? ' is-warning' : ''}`}
      role="group"
      aria-label="Hammer placement controls"
      style={{ display: 'none' }}
    >
      <div className="hammer-placement-hud-main">
        <span className={`hammer-placement-status-dot${hammerPlacement.targetUnavailable ? ' warning' : ''}`} aria-hidden="true" />
        <div className="entity-nameplate-labels">
          <span className="entity-nameplate-name" title={hammerPlacement.itemName}>{hammerPlacement.itemName}</span>
          <span className="hammer-placement-subtitle">
            {hammerPlacement.targetUnavailable
              ? 'Target unavailable'
              : hammerPlacement.targetName
                ? `Attach to ${hammerPlacement.targetName} · ${hammerPlacement.gridMode.toUpperCase()}`
                : `Pre-placement · ${hammerPlacement.gridMode.toUpperCase()} (${hammerPlacement.gridStepLabel})`}
          </span>
        </div>
        <div className="hammer-placement-hud-actions">
          <button
            type="button"
            tabIndex={-1}
            className="hammer-placement-btn confirm"
            data-hammer-placement-action="confirm"
            data-entity-nameplate-control="hammer-confirm"
            disabled={hammerPlacement.targetUnavailable}
            title={`${hammerPlacement.actionLabel} at current position (Enter)`}
            onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
            onMouseUp={event => event.stopPropagation()}
            onClick={event => { event.preventDefault(); event.stopPropagation(); spaceUiStore.confirmHammerPlacement(); }}
            onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
          >
            <LiaCheckSolid size={14} aria-hidden="true" />
            <span>{hammerPlacement.actionLabel}</span>
            <kbd>Enter</kbd>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="hammer-placement-btn cancel"
            data-hammer-placement-action="cancel"
            data-entity-nameplate-control="hammer-cancel"
            title="Cancel placement (RMB or Esc)"
            onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
            onMouseUp={event => event.stopPropagation()}
            onClick={event => { event.preventDefault(); event.stopPropagation(); spaceUiStore.cancelHammerPlacement(); }}
            onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
          >
            <LiaTimesSolid size={14} aria-hidden="true" />
            <span>Cancel</span>
            <kbd>RMB</kbd>
          </button>
        </div>
      </div>
      <div className="hammer-placement-hud-hints">
        <span>Drag <b className="axis-x">X</b> <b className="axis-y">Y</b> <b className="axis-z">Z</b> (LMB)</span>
        <span className="hammer-placement-hint-sep" aria-hidden="true">·</span>
        <span><kbd>Enter</kbd> {hammerPlacement.actionLabel.toLowerCase()}</span>
        <span className="hammer-placement-hint-sep" aria-hidden="true">·</span>
        <span><kbd>RMB</kbd> / <kbd>Esc</kbd> cancel</span>
      </div>
    </div>}
  </div>;
}

export function EntityContextMenu() {
  const { entityContextMenu, controller, currentUserName, hostingBusyIds, hosting, entityLabels, touchMode } = useSpaceUiFields(
    'entityContextMenu', 'controller', 'currentUserName', 'hostingBusyIds', 'hosting', 'entityLabels', 'touchMode');
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const [busy, setBusy] = useState(false);
  const [confirmDetach, setConfirmDetach] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmHosting, setConfirmHosting] = useState(false);
  const [hostingBudget, setHostingBudget] = useState('1');
  const [bodyTypeHelpOpen, setBodyTypeHelpOpen] = useState(false);
  useEffect(() => { setConfirmDetach(false); setConfirmDelete(false); setConfirmHosting(false); setHostingBudget('1'); setBodyTypeHelpOpen(false); }, [entityContextMenu?.contraption, entityContextMenu?.componentId]);
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu || !entityContextMenu) return;
    const update = () => setPosition(selectorMenuPosition(entityContextMenu,
      { width: menu.offsetWidth, height: menu.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(menu);
    window.addEventListener('resize', update);
    return () => { observer?.disconnect(); window.removeEventListener('resize', update); };
  }, [entityContextMenu]);
  if (!entityContextMenu) return null;
  const entity = entityContextMenu.contraption;
  const label = entityLabels.find(view => view.entity === entity);
  const status = label?.status ?? entityRunStatus(entity, currentUserName);
  const hasCode = label?.hasCode ?? (entity.hasRunnableScripts?.() !== false);
  const canControl = !entity.serverManaged || entity.serverCanControl === true;
  const canEdit = !entity.serverManaged || entity.serverCanEdit === true;
  const hostingBusy = busy || hostingBusyIds.includes(String(entity.publicId));
  const isHosted = entity.serverExecutionMode === 'hosted';
  const canResetRotation = canEdit && !isHosted && (!status.running || canControl);
  const canChangeBodyType = canEdit && !isHosted && (!status.running || canControl);
  const canDisassemble = canEdit && canControl && !isHosted;
  const canCut = canEdit && canControl && !isHosted && !status.running;
  const componentId = entityContextMenu.componentId;
  const component = componentId ? entity.getEntityNode?.(componentId) : null;
  const componentName = componentId ? entity.getComponentName?.(componentId) || componentId : '';
  const canDeleteComponent = !!component && component.parentId !== null && canEdit && !isHosted && (!status.running || canControl);
  const subtree = confirmDetach && componentId ? entity.collectSubtreeNodeIds(componentId) : null;
  const joints: ReturnType<Contraption['getConstraints']> = subtree ? entity.getConstraints() : [];
  const disconnected = subtree ? joints.filter(link =>
    (link.bodyA !== null && subtree.has(link.bodyA)) !== subtree.has(link.bodyB)
  ).map(link => link.id) : [];
  const hostingAction = async (enabled: boolean) => {
    if (hostingBusy) return;
    setBusy(true);
    try {
      const ok = enabled ? await spaceUiStore.hostEntity(entity, Number(hostingBudget))
        : await spaceUiStore.stopHostedEntity(String(entity.publicId));
      if (ok) setConfirmHosting(false);
      spaceUiStore.refresh();
    } finally { setBusy(false); }
  };
  const close = () => { if (!busy) spaceUiStore.closeEntityContextMenu(true); };
  const run = async (action: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const success = await controller?.performEntityMenuAction?.(entity, action, componentId);
      spaceUiStore.refresh();
      if (success && !['start', 'stop'].includes(action)) {
        spaceUiStore.closeEntityContextMenu(action !== 'program');
      }
    } finally { setBusy(false); }
  };
  return <div id="entity-context-menu-layer" className="selector-context-menu-layer"
    onPointerDown={event => { event.stopPropagation(); if (event.target === event.currentTarget) close(); }}
    onMouseDown={event => { event.stopPropagation(); if (event.target === event.currentTarget) close(); }}
    onMouseUp={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
    onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
    <div id="entity-context-menu" ref={menuRef} role="menu" aria-label="Entity actions"
      className="selector-context-menu entity-context-menu" style={position}>
      <div className="selector-context-header">
        <div><div className="selector-context-kicker">ENTITY MENU</div><div className="selector-context-title">{entityDisplayName(entity)}</div></div>
        <button type="button" className="selector-context-close" aria-label="Close entity menu" title="Close entity menu" disabled={busy} onClick={close}><LiaTimesSolid size={18} aria-hidden="true" /></button>
      </div>
      {(hasCode || status.running) && <EntityStatusBadge status={status} compact={false} />}
      <div className="selector-context-details">ID: {entity.publicId || entity.id}{!canControl ? ' · read only' : ''}</div>
      {componentId && <div className="selector-context-details">Selected component: {componentName}</div>}
      {entity.serverHostingCoreId != null && <div className="selector-context-details">Dedicated core {entity.serverHostingCoreId + 1}</div>}
      <div className="entity-body-type-row">
        <span id="entity-body-type-label">Type</span>
        <div className="entity-body-type-options" role="group" aria-labelledby="entity-body-type-label">
          {(['kinematic', 'dynamic'] as const).map(bodyType => <button key={bodyType} type="button" role="menuitemradio"
            aria-label={`Set entity type to ${bodyType}`} aria-checked={entity.bodyType === bodyType}
            className={entity.bodyType === bodyType ? 'active' : undefined} disabled={busy || !canChangeBodyType}
            title={isHosted ? 'Hosted entity body types cannot be changed from this client'
              : !canChangeBodyType ? 'This entity is read-only or occupied by another endpoint' : `Set root body to ${bodyType}`}
            onClick={() => void run(`set-${bodyType}`)}>{bodyType}</button>)}
        </div>
        <div className={`entity-body-type-help${bodyTypeHelpOpen ? ' is-open' : ''}`}>
          <button type="button" className="entity-body-type-help-trigger" aria-label="About entity body types"
            aria-expanded={bodyTypeHelpOpen}
            aria-describedby="entity-body-type-tooltip"
            onClick={() => setBodyTypeHelpOpen(value => !value)}>?</button>
          <div id="entity-body-type-tooltip" className="entity-body-type-tooltip" role="tooltip">
            <p><b>kinematic</b>: Moved by scripts; unaffected by gravity and forces. Collision-enabled movement is clipped against other entities.</p>
            <p><b>dynamic</b>: Simulated by physics automatically; responds immediately to forces, and to gravity and collisions when enabled. Switching from kinematic enables gravity.</p>
            <p>Applies to the entity's root body. Child bodies keep their own types.</p>
          </div>
        </div>
      </div>
      <div className="entity-context-actions">
        {hasCode && <EntityActionButton label="Start entity" caption="Start" icon={FaPlay} className="entity-action-start" disabled={busy || !canControl || status.running
          || (entity.serverExecutionMode === 'hosted' && !SPACE_HOSTING_UI_ENABLED)}
          title={entity.serverExecutionMode === 'hosted' && !SPACE_HOSTING_UI_ENABLED
            ? 'Server hosting is currently unavailable' : 'Start entity · run component scripts'}
          onClick={() => void run('start')} />}
        {(hasCode || status.running) && <EntityActionButton label="Stop entity" caption="Stop" icon={FaStop} className="entity-action-stop"
          title="Stop entity · halt component scripts and restore BodyConfig defaults"
          disabled={busy || !canControl || !status.running} onClick={() => void run('stop')} />}
        <EntityActionButton label="Reset entity rotation" caption="Reset rotation" icon={FaUndo} disabled={busy || !canResetRotation}
          title={isHosted ? 'Hosted entities cannot be rotated from this client' : 'Stops scripts and resets orientation and component poses while keeping position'}
          onClick={() => void run('reset-rotation')} />
        <EntityActionButton label="Disassemble entity" caption="Disassemble" icon={LiaObjectUngroupSolid} disabled={busy || !canDisassemble}
          title={isHosted ? 'Hosted entities cannot be disassembled from this client' : 'Align to the grid and convert the entity to terrain voxels (J). This removes all scripts, joints and components. Copy the entity first to keep them.'}
          onClick={() => void run('disassemble')} />
        {!SPACE_TUTORIAL && (SPACE_LOCAL_SESSION ? <OnlineSpaceNotice feature="hosting" compact /> : isHosted && entity.serverHostingEnabled ?
          <EntityActionButton label="Stop hosting" icon={FaStop} className="entity-action-stop" disabled={hostingBusy || entity.serverCanManageHosting !== true}
            title="Stop server execution early · preserve unused prepaid time" onClick={() => void hostingAction(false)} />
          : <EntityActionButton label="Host on server" caption="Host…" icon={LiaServerSolid} disabled={hostingBusy}
            title="One dedicated core · 1 credit/hour" onClick={() => { setConfirmHosting(value => !value); void spaceUiStore.refreshHosting(); }} />)}
        {!SPACE_LOCAL_SESSION && confirmHosting && <div className="entity-hosting-confirm">
          <div>Server hosting · 1 dedicated core · 1 credit/hour</div>
          <div className="selector-context-details">{hostingAvailabilityMessage(hosting)}. Unused prepaid time is preserved.</div>
          {status.running && !isHosted && <div className="selector-context-details">Execution in this browser will stop before hosting starts.</div>}
          <label>Maximum credit budget <input type="number" min="1" max="168" step="1" value={hostingBudget}
            aria-label="Hosting credit budget" disabled={hostingBusy} onChange={event => setHostingBudget(event.target.value)} /></label>
          <EntityActionButton label="Confirm hosting" caption={hostingBusy ? 'Starting…' : 'Start hosting'} icon={LiaServerSolid}
            disabled={hostingBusy} onClick={() => void hostingAction(true)} />
          <EntityActionButton label="Cancel hosting" caption="Cancel" icon={LiaTimesSolid} disabled={hostingBusy} onClick={() => setConfirmHosting(false)} />
        </div>}
        <EntityActionButton label="Duplicate entity" caption="Duplicate" icon={LiaCopySolid} disabled={busy || (!canControl && status.running)}
          title="Duplicate the entire entity beside the original" onClick={() => void run('duplicate')} />
        <EntityActionButton label="Copy entity to backpack" caption="Copy to backpack" icon={LiaCopySolid} disabled={busy || (!canControl && status.running)} onClick={() => void run('copy')} />
        <EntityActionButton label="Cut entity to backpack" caption="Cut to backpack" icon={LiaCutSolid} disabled={busy || !canCut}
          title="Move the stopped entity to the backpack with its code, then install it using Hammer" onClick={() => void run('cut')} />
        <EntityActionButton
          label="Open programming interface"
          caption="Program"
          icon={LiaCodeSolid}
          className={touchMode ? 'is-pc-only' : undefined}
          title={touchMode ? MOBILE_CODE_EDITOR_NOTICE : 'Open programming interface'}
          disabled={touchMode ? busy : (busy || !canEdit)}
          onClick={() => {
            if (touchMode) {
              spaceUiStore.showToast(MOBILE_CODE_EDITOR_NOTICE, { tone: 'warning' });
              spaceUiStore.closeEntityContextMenu(true);
              return;
            }
            void run('program');
          }}
        />
        <EntityActionButton label="Select all root blocks" caption="Select all" icon={LiaVectorSquareSolid} disabled={busy || !canEdit} onClick={() => void run('select-all')} />
        <EntityActionButton label="Copy entity ID" caption="Copy ID" icon={LiaIdCardSolid} disabled={busy} onClick={async () => {
          try { await navigator.clipboard.writeText(String(entity.publicId || entity.id)); spaceUiStore.showToast('Entity ID copied'); }
          catch { spaceUiStore.showToast('Unable to copy entity ID', { tone: 'warning' }); }
        }} />
        {componentId && (confirmDetach ? <div className="entity-delete-confirm" role="alert">
          <span>Move [{componentName}] and its children to the backpack with their scripts and internal joints?
            {disconnected.length > 0 && ` Disconnects ${disconnected.join(', ')}.`}</span>
          <EntityActionButton label="Detach to backpack" caption="Detach" icon={LiaCheckSolid}
            disabled={busy || !canDeleteComponent} onClick={() => void run('detach-component')} />
          <EntityActionButton label="Cancel detach" caption="Cancel" icon={LiaTimesSolid} disabled={busy} onClick={() => setConfirmDetach(false)} />
        </div> : <EntityActionButton label="Detach component to backpack" caption="Detach…" icon={LiaCutSolid}
          disabled={busy || !canDeleteComponent} onClick={() => { setConfirmDelete(false); setConfirmDetach(true); }} />)}
        {confirmDelete ? <div className="entity-delete-confirm" role="alert">
          <span>{componentId ? `Delete selected component [${componentName}] and its children, or the entire entity?` : 'Delete this entire entity?'} This cannot be undone.</span>
          {componentId && <EntityActionButton label="Delete selected component" caption="Selected component" icon={LiaTrashAltSolid}
            className="danger" disabled={busy || !canDeleteComponent} onClick={() => void run('delete-component')} />}
          <EntityActionButton label={busy ? 'Deleting…' : componentId ? 'Delete entire entity' : 'Confirm delete'}
            caption={componentId ? 'Entire entity' : busy ? 'Deleting…' : 'Confirm delete'} icon={LiaCheckSolid}
            className="danger" disabled={busy || !canControl} onClick={() => void run('delete')} />
          <EntityActionButton label="Cancel deletion" caption="Cancel" icon={LiaTimesSolid} disabled={busy} onClick={() => setConfirmDelete(false)} />
        </div> : <EntityActionButton label={componentId ? 'Delete component or entity…' : 'Delete entity…'} caption="Delete…"
          icon={LiaTrashAltSolid} className="danger" disabled={busy || (!canControl && !canDeleteComponent)} onClick={() => { setConfirmDetach(false); setConfirmDelete(true); }} />}
      </div>
    </div>
  </div>;
}

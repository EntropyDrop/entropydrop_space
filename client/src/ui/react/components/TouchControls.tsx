import React, { useEffect, useRef, useState } from 'react';
import {
  LiaBoxesSolid,
  LiaCheckSolid,
  LiaCodeSolid,
  LiaCompassSolid,
  LiaEyeDropperSolid,
  LiaEyeSolid,
  LiaSlidersHSolid,
  LiaTimesSolid,
  LiaUndoSolid,
} from 'react-icons/lia';
import { TbBox, TbCylinder, TbLine, TbSphere, TbStairs } from 'react-icons/tb';
import { colorToHex } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import { gradientCss, normalizePaletteEntry, type PaletteEntry } from '@entropydrop/space-engine/voxel/Palette.ts';
import {
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  voxelMaterialEmission,
  voxelMaterialMetalPolish,
  voxelMaterialTransparency,
} from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { SpecialTool } from '../../../engine/controls/ControlBindings.ts';
import type { SelectorShape } from '../../../engine/controls/SelectorShapes.ts';
import {
  canRequestLandscapeOrientationLock,
  clampAdaptiveJoystickCenter,
  computeJoystickAxes,
  formatInputCodeLabel,
  readStoredJoystickPosition,
  requestLandscapeOrientationLock,
  resolveSavedJoystickCenter,
  saveJoystickPosition,
  type SavedJoystickPosition,
} from '../../../engine/controls/MobileInput.ts';
import { InventoryThumbnailRenderer } from '../../../engine/render/InventoryThumbnailRenderer.ts';
import { MOBILE_CODE_EDITOR_NOTICE, spaceUiStore } from '../store/SpaceUiStore.ts';
import { useSpaceUiFields } from '../store/useSpaceUi.ts';

const JOYSTICK_DEFAULT_SIZE = 112;
const JOYSTICK_MAX_RADIUS = 44;
const JOYSTICK_EDGE_PADDING = 8;

const NEUTRAL_JOYSTICK_AXES = {
  x: 0,
  y: 0,
  magnitude: 0,
  forward: false,
  backward: false,
  left: false,
  right: false,
  sprint: false,
};

const SELECTOR_SHAPE_OPTIONS: ReadonlyArray<{
  id: SelectorShape;
  label: string;
  icon: React.ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
}> = [
  { id: 'box', label: 'Box', icon: TbBox },
  { id: 'cylinder', label: 'Cylinder', icon: TbCylinder },
  { id: 'sphere', label: 'Sphere', icon: TbSphere },
  { id: 'stairs', label: 'Stairs', icon: TbStairs },
  { id: 'line', label: 'Line', icon: TbLine },
];

function formatVoxelMaterialLabel(materialId: number): string {
  if (isEmissiveVoxelMaterial(materialId)) return `Glow ${voxelMaterialEmission(materialId)}%`;
  if (isMetalVoxelMaterial(materialId)) return `Metal ${voxelMaterialMetalPolish(materialId)}%`;
  if (isTranslucentVoxelMaterial(materialId)) return `Trans ${voxelMaterialTransparency(materialId)}%`;
  return 'Default';
}

function VirtualJoystick({ disabled = false }: { disabled?: boolean }) {
  const { controller } = useSpaceUiFields('controller');
  const joystickRef = useRef<HTMLDivElement | null>(null);
  const activePointerId = useRef<number | null>(null);
  const originRef = useRef({ x: 0, y: 0 });
  const maxRadiusRef = useRef(JOYSTICK_MAX_RADIUS);
  const cleanupFallbackRef = useRef<(() => void) | null>(null);
  const savedPosRef = useRef<SavedJoystickPosition | null>(readStoredJoystickPosition());
  const [center, setCenter] = useState<{ x: number; y: number } | null>(() => {
    if (!savedPosRef.current || typeof window === 'undefined') return null;
    return resolveSavedJoystickCenter(savedPosRef.current, {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      joystickSize: JOYSTICK_DEFAULT_SIZE,
      edgePadding: JOYSTICK_EDGE_PADDING,
    });
  });
  const [knob, setKnob] = useState({ x: 0, y: 0, active: false, sprint: false });

  const clearFallbackListeners = () => {
    cleanupFallbackRef.current?.();
    cleanupFallbackRef.current = null;
  };

  const release = () => {
    clearFallbackListeners();
    activePointerId.current = null;
    setKnob({ x: 0, y: 0, active: false, sprint: false });
    controller?.setVirtualJoystick?.(NEUTRAL_JOYSTICK_AXES);
  };

  useEffect(() => {
    if (disabled && activePointerId.current !== null) release();
  }, [disabled]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncSavedCenter = () => {
      if (!savedPosRef.current || activePointerId.current !== null) return;
      const joystickSize = joystickRef.current?.offsetWidth || JOYSTICK_DEFAULT_SIZE;
      setCenter(resolveSavedJoystickCenter(savedPosRef.current, {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        joystickSize,
        edgePadding: JOYSTICK_EDGE_PADDING,
      }));
    };
    syncSavedCenter();
    window.addEventListener('resize', syncSavedCenter);
    window.addEventListener('orientationchange', syncSavedCenter);
    window.visualViewport?.addEventListener('resize', syncSavedCenter);
    return () => {
      window.removeEventListener('resize', syncSavedCenter);
      window.removeEventListener('orientationchange', syncSavedCenter);
      window.visualViewport?.removeEventListener('resize', syncSavedCenter);
    };
  }, []);

  useEffect(() => () => {
    clearFallbackListeners();
    activePointerId.current = null;
    controller?.setVirtualJoystick?.(NEUTRAL_JOYSTICK_AXES);
  }, [controller]);

  const applyPoint = (clientX: number, clientY: number) => {
    const dx = clientX - originRef.current.x;
    const dy = clientY - originRef.current.y;
    const maxRadius = maxRadiusRef.current;
    const axes = computeJoystickAxes(dx, dy, maxRadius);
    setKnob({
      x: axes.x * maxRadius,
      y: axes.y * maxRadius,
      active: true,
      sprint: axes.sprint,
    });
    controller?.setVirtualJoystick?.(axes);
  };

  return (
    <>
      <div
        id="touch-joystick-zone"
        className={`touch-joystick-zone${knob.active ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}`}
        role="application"
        aria-label="Movement joystick"
        onPointerDown={event => {
          if (disabled || activePointerId.current !== null) return;
          if (event.pointerType === 'mouse' && event.button !== 0) return;
          if (controller?.tryBeginTouchGizmoDrag?.(event.nativeEvent)) {
            event.stopPropagation();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          activePointerId.current = event.pointerId;
          let captured = false;
          try {
            if (typeof event.currentTarget.setPointerCapture === 'function') {
              event.currentTarget.setPointerCapture(event.pointerId);
              captured = true;
            }
          } catch {
            // Synthetic or emulated pointers may reject capture.
          }
          if (!captured && typeof window !== 'undefined') {
            const onMove = (moveEvent: PointerEvent) => {
              if (activePointerId.current !== moveEvent.pointerId) return;
              moveEvent.preventDefault();
              applyPoint(moveEvent.clientX, moveEvent.clientY);
            };
            const onEnd = (endEvent: PointerEvent) => {
              if (activePointerId.current !== endEvent.pointerId) return;
              release();
            };
            window.addEventListener('pointermove', onMove, { passive: false });
            window.addEventListener('pointerup', onEnd);
            window.addEventListener('pointercancel', onEnd);
            cleanupFallbackRef.current = () => {
              window.removeEventListener('pointermove', onMove);
              window.removeEventListener('pointerup', onEnd);
              window.removeEventListener('pointercancel', onEnd);
            };
          }
          const joystickSize = joystickRef.current?.offsetWidth || JOYSTICK_DEFAULT_SIZE;
          maxRadiusRef.current = Math.max(32, Math.round(joystickSize * 0.4));
          originRef.current = { x: event.clientX, y: event.clientY };
          const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 844;
          const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 390;
          const nextCenter = clampAdaptiveJoystickCenter(event.clientX, event.clientY, {
            viewportWidth,
            viewportHeight,
            joystickSize,
            edgePadding: JOYSTICK_EDGE_PADDING,
          });
          setCenter(nextCenter);
          const saved = saveJoystickPosition({
            rx: nextCenter.x / Math.max(1, viewportWidth),
            ry: nextCenter.y / Math.max(1, viewportHeight),
          });
          if (saved) savedPosRef.current = saved;
          applyPoint(event.clientX, event.clientY);
        }}
        onPointerMove={event => {
          if (activePointerId.current !== event.pointerId) return;
          event.preventDefault();
          event.stopPropagation();
          applyPoint(event.clientX, event.clientY);
        }}
        onPointerUp={event => {
          if (activePointerId.current !== event.pointerId) return;
          event.preventDefault();
          event.stopPropagation();
          release();
        }}
        onPointerCancel={event => {
          if (activePointerId.current !== event.pointerId) return;
          release();
        }}
        onLostPointerCapture={() => {
          if (activePointerId.current !== null) release();
        }}
        onContextMenu={event => event.preventDefault()}
      />
      <div className="touch-left-cluster">
        <div
          id="touch-joystick"
          ref={joystickRef}
          className={`touch-joystick${center ? ' is-floating' : ''}${knob.active ? ' is-active' : ''}${knob.sprint ? ' is-sprinting' : ''}`}
          style={center ? { left: `${center.x}px`, top: `${center.y}px` } : undefined}
          aria-hidden="true"
        >
          <div className="touch-joystick-ring" aria-hidden="true" />
          <div
            className="touch-joystick-knob"
            aria-hidden="true"
            style={{ transform: `translate3d(${knob.x}px, ${knob.y}px, 0)` }}
          />
          {knob.sprint ? <span className="touch-joystick-sprint">SPRINT</span> : null}
        </div>
      </div>
    </>
  );
}

export function HoldKeyButton({
  code,
  label,
  ariaLabel,
  className = '',
  id,
}: {
  code: string;
  label: React.ReactNode;
  ariaLabel: string;
  className?: string;
  id?: string;
}) {
  const { controller } = useSpaceUiFields('controller');
  const [pressed, setPressed] = useState(false);
  const pointerIdRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (pointerIdRef.current !== null) {
      controller?.setVirtualKey?.(code, false);
    }
  }, [controller, code]);

  const release = () => {
    if (pointerIdRef.current === null) return;
    pointerIdRef.current = null;
    setPressed(false);
    controller?.setVirtualKey?.(code, false);
  };

  return (
    <button
      id={id}
      type="button"
      className={`touch-btn ${className}${pressed ? ' is-pressed' : ''}`}
      aria-label={ariaLabel}
      aria-pressed={pressed}
      onPointerDown={event => {
        if (pointerIdRef.current !== null) return;
        event.preventDefault();
        event.stopPropagation();
        pointerIdRef.current = event.pointerId;
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic or emulated pointers may reject capture.
        }
        setPressed(true);
        controller?.setVirtualKey?.(code, true);
      }}
      onPointerUp={event => {
        if (pointerIdRef.current !== event.pointerId) return;
        event.preventDefault();
        event.stopPropagation();
        release();
      }}
      onPointerCancel={release}
      onLostPointerCapture={release}
      onContextMenu={event => event.preventDefault()}
    >
      {label}
    </button>
  );
}

/** Secondary touch actions housed inside the top-right mobile menu drawer. */
export function MobileTopRightControls() {
  const state = useSpaceUiFields(
    'hotbarSlots',
    'selectedHotbarIndex',
    'controller',
    'isFlying',
    'isDriving',
    'drivenVehicleInputCodes',
    'wrenchTarget',
    'wrenchGrabActive',
    'selector',
    'brushMicro',
    'hammerMicro',
    'hammerPlacementActive',
    'hammerPlacement',
    'modelingView',
    'touchMultiSelect',
    'perspective',
    'mobileToolDrawerOpen',
    'mobileModelingPropsOpen',
  );

  const controller = state.controller;
  const activeTool = state.hotbarSlots[state.selectedHotbarIndex]?.value || SpecialTool.SELECTOR;
  const targetEntity = state.wrenchTarget;
  const hasEntityTarget = Boolean(targetEntity);
  const perspectiveShort = state.perspective === 'first_person'
    ? '1st View'
    : state.perspective === 'third_person'
      ? '3rd Back'
      : '3rd Front';

  const closeMenu = () => spaceUiStore.setMobileMenuOpen(false);

  return (
    <div className="mobile-menu-controls">
      <div className="mobile-menu-section-title">Movement &amp; Camera</div>
      <div className="mobile-menu-grid">
        {state.isDriving ? (
          <button
            type="button"
            id="touch-exit-drive-btn"
            className="mobile-menu-btn is-danger"
            aria-label="Leave vehicle seat"
            onClick={() => {
              controller?.toggleDriveVehicle?.();
              closeMenu();
            }}
          >
            Exit Seat
          </button>
        ) : (
          <button
            type="button"
            id="touch-fly-btn"
            className={`mobile-menu-btn${state.isFlying ? ' is-active' : ''}`}
            aria-label="Toggle flight mode"
            aria-pressed={state.isFlying}
            onClick={() => controller?.toggleFlyMode?.()}
          >
            {state.isFlying ? 'Flying (On)' : 'Fly Mode'}
          </button>
        )}

        {state.isDriving ? (
          <HoldKeyButton
            id="touch-shift-btn"
            code="ShiftLeft"
            label="Hold Shift"
            ariaLabel="Hold Shift while driving"
            className="mobile-menu-btn"
          />
        ) : state.isFlying ? (
          <HoldKeyButton
            id="touch-descend-btn"
            code="ShiftLeft"
            label="Hold Down"
            ariaLabel="Hold to descend while flying"
            className="mobile-menu-btn"
          />
        ) : null}

        <button
          type="button"
          id="touch-perspective-btn"
          className="mobile-menu-btn"
          aria-label="Cycle camera perspective"
          onClick={() => controller?.togglePerspective?.()}
        >
          <LiaEyeSolid size={15} aria-hidden="true" />
          <span>{perspectiveShort}</span>
        </button>

        {!state.isDriving ? (
          <button
            type="button"
            id="touch-drive-btn"
            className={`mobile-menu-btn${hasEntityTarget ? ' is-accent' : ''}`}
            disabled={!hasEntityTarget}
            aria-label="Mount vehicle seat"
            onClick={() => {
              controller?.toggleDriveVehicle?.();
              closeMenu();
            }}
          >
            <LiaCompassSolid size={15} aria-hidden="true" />
            <span>Drive</span>
          </button>
        ) : null}

        <button
          type="button"
          id="touch-code-btn"
          className="mobile-menu-btn is-pc-only"
          aria-label="Entity code editor (recommended on PC)"
          title={MOBILE_CODE_EDITOR_NOTICE}
          onClick={() => {
            closeMenu();
            spaceUiStore.showToast(MOBILE_CODE_EDITOR_NOTICE, { tone: 'warning' });
          }}
        >
          <LiaCodeSolid size={15} aria-hidden="true" />
          <span>Code (PC)</span>
        </button>
      </div>

      {state.isDriving && state.drivenVehicleInputCodes.length > 0 ? (
        <>
          <div className="mobile-menu-section-title">Vehicle Inputs</div>
          <div className="mobile-menu-grid">
            {state.drivenVehicleInputCodes.map(code => (
              <HoldKeyButton
                key={code}
                code={code}
                label={formatInputCodeLabel(code)}
                ariaLabel={`Vehicle input ${formatInputCodeLabel(code)}`}
                className="mobile-menu-btn touch-vehicle-key"
              />
            ))}
          </div>
        </>
      ) : null}

      <div className="mobile-menu-section-title">Tool &amp; Inventory</div>
      <div className="mobile-menu-grid">
        <button
          type="button"
          id="touch-tool-drawer-btn"
          className={`mobile-menu-btn${state.mobileToolDrawerOpen ? ' is-active' : ''}`}
          aria-label="Toggle tool options"
          aria-expanded={state.mobileToolDrawerOpen}
          onClick={() => {
            closeMenu();
            spaceUiStore.setMobileToolDrawerOpen(true);
          }}
        >
          <LiaSlidersHSolid size={15} aria-hidden="true" />
          <span>Tool Options</span>
        </button>

        <button
          type="button"
          id="touch-backpack-btn"
          className="mobile-menu-btn"
          aria-label="Open backpack and market"
          onClick={() => {
            closeMenu();
            spaceUiStore.toggleInventoryModal(true);
          }}
        >
          <LiaBoxesSolid size={15} aria-hidden="true" />
          <span>Backpack</span>
        </button>

        {(activeTool === SpecialTool.SHOVEL || activeTool === SpecialTool.SPOON || activeTool === SpecialTool.BRUSH) ? (
          <>
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label="Sample color from targeted block"
              onClick={() => {
                controller?.sampleTargetedColorOrAssemble?.();
                closeMenu();
              }}
            >
              <LiaEyeDropperSolid size={15} aria-hidden="true" />
              <span>Pick Color</span>
            </button>
            {activeTool !== SpecialTool.BRUSH ? (
              <button
                type="button"
                className="mobile-menu-btn"
                aria-label="Recolor targeted block"
                onClick={() => {
                  controller?.performSecondaryAction?.({ shiftKey: true });
                  closeMenu();
                }}
              >
                Dye Block
              </button>
            ) : (
              <button
                type="button"
                className={`mobile-menu-btn${state.brushMicro ? ' is-active' : ''}`}
                aria-label="Toggle brush grid size"
                onClick={() => controller?.toggleBrushMicroMode?.()}
              >
                Grid: {state.brushMicro ? 'MICRO' : 'STD'}
              </button>
            )}
          </>
        ) : null}

        {activeTool === SpecialTool.SELECTOR ? (
          <>
            <button
              type="button"
              className={`mobile-menu-btn${state.touchMultiSelect ? ' is-active' : ''}`}
              aria-label="Toggle multi-select mode"
              aria-pressed={state.touchMultiSelect}
              onClick={() => controller?.setTouchMultiSelect?.(!state.touchMultiSelect)}
            >
              Multi-Select
            </button>
            <button
              type="button"
              className={`mobile-menu-btn${state.selector.micro ? ' is-active' : ''}`}
              aria-label="Toggle selector grid size"
              onClick={() => controller?.toggleSelectorMicroMode?.()}
            >
              Grid: {state.selector.micro ? 'MICRO' : 'STD'}
            </button>
            {state.selector.hasSelection ? (
              <>
                <button
                  type="button"
                  className="mobile-menu-btn"
                  aria-label="Rotate selection around Y axis"
                  onClick={() => controller?.rotateActiveToolSelection?.(1, 'y')}
                >
                  Rotate Y
                </button>
                <button
                  type="button"
                  className="mobile-menu-btn"
                  aria-label="Rotate selection around X axis"
                  onClick={() => controller?.rotateActiveToolSelection?.(1, 'x')}
                >
                  Rotate X
                </button>
                <button
                  type="button"
                  className="mobile-menu-btn is-danger"
                  aria-label="Clear selection"
                  onClick={() => {
                    controller?.clearSelection?.();
                    closeMenu();
                  }}
                >
                  Clear Sel
                </button>
              </>
            ) : null}
          </>
        ) : null}

        {activeTool === SpecialTool.HAMMER && !state.hammerPlacementActive ? (
          <>
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label="Rotate item around Y axis"
              onClick={() => controller?.rotateActiveToolSelection?.(1, 'y')}
            >
              Rotate Y
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label="Rotate item around X axis"
              onClick={() => controller?.rotateActiveToolSelection?.(1, 'x')}
            >
              Rotate X
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label="Create voxel text"
              onClick={() => {
                closeMenu();
                controller?.openTextCreation?.();
              }}
            >
              Create Text
            </button>
            <button
              type="button"
              className={`mobile-menu-btn${state.hammerMicro ? ' is-active' : ''}`}
              aria-label="Toggle hammer grid size"
              onClick={() => controller?.toggleHammerMicroMode?.()}
            >
              Grid: {state.hammerMicro ? 'MICRO' : 'STD'}
            </button>
          </>
        ) : null}

        {activeTool === SpecialTool.HAMMER && state.hammerPlacementActive ? (
          <>
            {(['x', 'y', 'z'] as const).map(axis => (
              <React.Fragment key={axis}>
                <button
                  type="button"
                  className={`mobile-menu-btn axis-${axis}`}
                  aria-label={`Move ${axis.toUpperCase()} minus`}
                  onClick={() => controller?.hammerPlacement?.nudgeAxis?.(axis, -1)}
                >
                  {axis.toUpperCase()}−
                </button>
                <button
                  type="button"
                  className={`mobile-menu-btn axis-${axis}`}
                  aria-label={`Move ${axis.toUpperCase()} plus`}
                  onClick={() => controller?.hammerPlacement?.nudgeAxis?.(axis, 1)}
                >
                  {axis.toUpperCase()}+
                </button>
              </React.Fragment>
            ))}
          </>
        ) : null}

        {activeTool === SpecialTool.WRENCH ? (
          <>
            <button
              type="button"
              className="mobile-menu-btn"
              disabled={!hasEntityTarget && !state.wrenchGrabActive}
              aria-label="Move entity closer"
              onClick={() => controller?.adjustWrenchDistance?.(-0.75)}
            >
              Move Near
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              disabled={!hasEntityTarget && !state.wrenchGrabActive}
              aria-label="Move entity farther"
              onClick={() => controller?.adjustWrenchDistance?.(0.75)}
            >
              Move Far
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              disabled={!targetEntity}
              aria-label="Start or stop entity scripts"
              onClick={() => {
                if (targetEntity) void spaceUiStore.toggleEntityRun(targetEntity);
              }}
            >
              Run / Stop
            </button>
          </>
        ) : null}

        {activeTool === SpecialTool.MODELING ? (
          <>
            <button
              type="button"
              className={`mobile-menu-btn${state.mobileModelingPropsOpen ? ' is-active' : ''}`}
              aria-label="Toggle decoration properties panel"
              aria-expanded={state.mobileModelingPropsOpen}
              onClick={() => {
                closeMenu();
                spaceUiStore.setMobileModelingPropsOpen();
              }}
            >
              Properties
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              disabled={!state.modelingView.editable}
              aria-label="Duplicate selected decoration"
              onClick={() => controller?.modeling?.duplicate?.()}
            >
              Copy
            </button>
            <button
              type="button"
              className="mobile-menu-btn is-danger"
              disabled={!state.modelingView.editable}
              aria-label="Delete selected decoration"
              onClick={() => controller?.modeling?.remove?.()}
            >
              Delete
            </button>
            <button
              type="button"
              className="mobile-menu-btn"
              disabled={!state.modelingView.canUndo || state.modelingView.isDragging}
              aria-label="Undo decoration edit"
              onClick={() => controller?.modeling?.undo?.()}
            >
              <LiaUndoSolid size={15} aria-hidden="true" />
              <span>Undo</span>
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Compact contextual radio-group & selection-morph toolbar for special tools. */
function TouchGridRadioGroup({
  activeTool,
  controller,
  selectorMicro,
  brushMicro,
  hammerMicro,
  hammerPlacementActive,
}: {
  activeTool: string;
  controller: any;
  selectorMicro: boolean;
  brushMicro: boolean;
  hammerMicro: boolean;
  hammerPlacementActive: boolean;
}) {
  let groupLabel = '';
  let isMicro = false;
  let disabled = false;
  let onSelectMicro: ((nextMicro: boolean) => void) | null = null;

  if (activeTool === SpecialTool.SELECTOR) {
    groupLabel = 'Selector voxel grid';
    isMicro = selectorMicro;
    onSelectMicro = () => { controller?.toggleSelectorMicroMode?.(); };
  } else if (activeTool === SpecialTool.HAMMER) {
    groupLabel = 'Hammer voxel grid';
    isMicro = hammerMicro;
    disabled = hammerPlacementActive;
    onSelectMicro = () => { controller?.toggleHammerMicroMode?.(); };
  } else if (activeTool === SpecialTool.BRUSH) {
    groupLabel = 'Brush voxel grid';
    isMicro = brushMicro;
    onSelectMicro = () => { controller?.toggleBrushMicroMode?.(); };
  } else {
    return null;
  }

  return (
    <div id="touch-grid-radio-group" className="touch-radio-group touch-grid-radio touch-right-grid-radio" role="group" aria-label={groupLabel}>
      <button
        type="button"
        id="touch-grid-std"
        className="touch-radio-btn"
        aria-label="STD voxel grid"
        title="Standard 1m voxel grid"
        aria-pressed={!isMicro}
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled || !isMicro) return;
          onSelectMicro?.(false);
        }}
      >
        STD
      </button>
      <button
        type="button"
        id="touch-grid-micro"
        className="touch-radio-btn"
        aria-label="MICRO voxel grid"
        title="Micro 1/8m voxel grid"
        aria-pressed={isMicro}
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled || isMicro) return;
          onSelectMicro?.(true);
        }}
      >
        MICRO
      </button>
    </div>
  );
}

function ToolContextToolbar({
  activeTool,
  controller,
  selector,
  hammerPlacementActive,
  modelingView,
  mobileModelingPropsOpen,
  selectedColor,
  selectedColorIndex,
  selectedMaterialId,
  paletteColors,
  selectedInventoryIndex,
  inventoryRevision,
}: {
  activeTool: string;
  controller: any;
  selector: {
    micro: boolean;
    shape: SelectorShape;
    hasSelection: boolean;
    canModify: boolean;
  };
  hammerPlacementActive: boolean;
  modelingView: {
    selection: any;
    editable: boolean;
    canUndo: boolean;
    isDragging: boolean;
  };
  mobileModelingPropsOpen: boolean;
  selectedColor: number;
  selectedColorIndex: number;
  selectedMaterialId: number;
  paletteColors: PaletteEntry[];
  selectedInventoryIndex: number;
  inventoryRevision: number;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const thumbnailRenderer = InventoryThumbnailRenderer.getInstance();
  React.useSyncExternalStore(thumbnailRenderer.subscribe, thumbnailRenderer.getRevision, thumbnailRenderer.getRevision);
  const hasModelingSelection = Boolean(modelingView.selection);
  const showsActiveColor = activeTool === SpecialTool.SHOVEL
    || activeTool === SpecialTool.SPOON
    || activeTool === SpecialTool.BRUSH;
  const hasContent = (activeTool === SpecialTool.SELECTOR && selector.hasSelection)
    || activeTool === SpecialTool.HAMMER
    || showsActiveColor
    || (activeTool === SpecialTool.MODELING && hasModelingSelection);

  const toolbarKey = `${activeTool}:${selector.hasSelection}:${hammerPlacementActive}:${hasModelingSelection}`;

  // Fallback roving tabindex only when native HTML focusgroup is unavailable.
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!hasContent || !bar || typeof HTMLElement === 'undefined' || 'focusGroup' in HTMLElement.prototype) return;

    const getItems = () => Array.from(bar.querySelectorAll<HTMLButtonElement>('button'));
    const syncTabIndex = (activeEl?: Element | null) => {
      const items = getItems();
      if (items.length === 0) return;
      const target = activeEl && items.includes(activeEl as HTMLButtonElement)
        ? activeEl as HTMLButtonElement
        : items.find(item => item.tabIndex === 0) || items[0];
      items.forEach(item => { item.tabIndex = item === target ? 0 : -1; });
    };

    syncTabIndex(typeof document !== 'undefined' ? document.activeElement : null);

    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof HTMLButtonElement) syncTabIndex(event.target);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const items = getItems();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      if (current < 0) return;
      const rtl = getComputedStyle(bar).direction === 'rtl';
      let nextIndex: number | null = null;
      if (event.key === 'ArrowRight') nextIndex = (current + (rtl ? -1 : 1) + items.length) % items.length;
      else if (event.key === 'ArrowLeft') nextIndex = (current + (rtl ? 1 : -1) + items.length) % items.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = items.length - 1;
      if (nextIndex === null) return;
      event.preventDefault();
      syncTabIndex(items[nextIndex]);
      items[nextIndex].focus();
    };

    bar.addEventListener('focusin', onFocusIn);
    bar.addEventListener('keydown', onKeyDown);
    return () => {
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('keydown', onKeyDown);
    };
  }, [hasContent, toolbarKey]);

  if (!hasContent) return null;

  const toolbarLabel = activeTool === SpecialTool.SELECTOR
    ? 'Selector options'
    : activeTool === SpecialTool.HAMMER
      ? 'Hammer options'
      : activeTool === SpecialTool.BRUSH
        ? 'Brush options'
        : activeTool === SpecialTool.SHOVEL
          ? 'Shovel options'
          : activeTool === SpecialTool.SPOON
            ? 'Spoon options'
            : 'Modeling selection options';

  const activeHex = colorToHex(selectedColor ?? 0xf2a93b).toUpperCase();
  const activeEntry = normalizePaletteEntry(paletteColors[selectedColorIndex], activeHex);
  const activeMaterialId = Number.isFinite(selectedMaterialId) ? selectedMaterialId : activeEntry.materialId;
  const activeMaterialLabel = formatVoxelMaterialLabel(activeMaterialId);
  const activeSwatchBg = activeEntry.stops.length > 1 ? gradientCss(activeEntry.stops) : activeHex;
  const swatchClass = [
    'touch-color-swatch',
    isMetalVoxelMaterial(activeMaterialId) ? 'color-chip-metal' : '',
    isEmissiveVoxelMaterial(activeMaterialId) ? 'is-emissive' : '',
    isTranslucentVoxelMaterial(activeMaterialId) ? 'is-translucent' : '',
  ].filter(Boolean).join(' ');

  const renderActiveColorControl = () => (
    <div
      id="touch-color-material-group"
      className="touch-toolbar-group touch-color-group"
      role="group"
      aria-label="Active color and material"
    >
      <button
        type="button"
        id="touch-active-color-btn"
        className="touch-toolbar-action-btn touch-color-indicator-btn"
        aria-label={`${activeMaterialLabel} ${activeHex}, open palette and material editor`}
        title={`Palette ${selectedColorIndex + 1} · ${activeHex} · ${activeMaterialLabel}`}
        onClick={() => spaceUiStore.openColorPicker()}
      >
        <span className={swatchClass} style={{ background: activeSwatchBg }} aria-hidden="true" />
        <span className="touch-color-meta">
          <span className="touch-color-material">{activeMaterialLabel}</span>
          <span className="touch-color-hex">{activeHex}</span>
        </span>
      </button>
    </div>
  );

  const selectedEntity = controller?.selectedBlockSelection?.contraption
    || controller?.selectedSubtree?.contraption
    || null;
  const canRotateSelection = selector.canModify
    && (!selectedEntity || controller?.canEditEntityInternals?.(selectedEntity) !== false);
  const canSelectAll = Boolean(controller?.getSelectorSelectAllTarget?.());
  const activeShape: SelectorShape = selector.shape || 'box';

  const activeHammerSlotIndex = Number.isInteger(selectedInventoryIndex) && selectedInventoryIndex >= 0
    ? selectedInventoryIndex
    : 0;
  const activeHammerItem = activeTool === SpecialTool.HAMMER
    ? (controller?.inventories?.item?.items?.[activeHammerSlotIndex] ?? null)
    : null;

  const renderActiveHammerItemControl = () => {
    const item = activeHammerItem;
    const itemKind = item?.kind === 'item'
      ? (item.blockSet && item.entityList?.length ? 'mixed' : item.blockSet ? 'blockset' : 'entity')
      : item?.kind || item?.type || 'item';
    const kindGlyph = itemKind === 'blockset' ? 'B' : itemKind === 'mixed' ? 'M' : 'E';
    const name = item
      ? (controller?.inventoryItemName?.('item', item, activeHammerSlotIndex)
        || item?.name
        || item?.rootComponentId
        || `Slot ${activeHammerSlotIndex + 1}`)
      : 'Empty';
    const count = item ? (item?.blockCount || item?.blocks?.length || 0) : 0;
    const thumbnail = item ? thumbnailRenderer.getThumbnail(item, 64, inventoryRevision) : null;
    const subLabel = item
      ? `#${activeHammerSlotIndex + 1}${count ? ` · ${count}` : ''}`
      : 'Backpack';

    return (
      <div
        id="touch-hammer-active-item-group"
        className="touch-toolbar-group touch-hammer-item-group"
        role="group"
        aria-label="Selected Hammer item"
      >
        <button
          type="button"
          id="touch-hammer-active-item-btn"
          className="touch-toolbar-action-btn touch-hammer-item-btn"
          aria-label={item
            ? `Selected item Slot ${activeHammerSlotIndex + 1}: ${name}, open backpack to choose another`
            : 'No item selected, open backpack'}
          title={item
            ? `Slot ${activeHammerSlotIndex + 1}: ${name}${count ? ` · ${count} blocks` : ''} · Tap to choose in Backpack`
            : 'Tap to choose an item in Backpack'}
          aria-disabled={hammerPlacementActive || undefined}
          onClick={() => {
            if (hammerPlacementActive) return;
            spaceUiStore.toggleInventoryModal(true);
          }}
        >
          <span className="touch-hammer-item-preview" aria-hidden="true">
            {thumbnail ? (
              <img className="touch-hammer-item-thumb" src={thumbnail} alt="" draggable={false} />
            ) : item ? (
              <span className="touch-hammer-item-glyph">{kindGlyph}</span>
            ) : (
              <LiaBoxesSolid size={16} aria-hidden="true" />
            )}
          </span>
          <span className="touch-hammer-item-meta">
            <span className="touch-hammer-item-name">{name}</span>
            <span className="touch-hammer-item-sub">{subLabel}</span>
          </span>
        </button>
      </div>
    );
  };

  return (
    <div className="touch-tool-toolbar-dock">
      <div
        id="touch-tool-toolbar"
        ref={toolbarRef}
        className="touch-tool-toolbar"
        role="toolbar"
        aria-label={toolbarLabel}
        {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      >
        {activeTool === SpecialTool.SELECTOR && selector.hasSelection ? (
          <>
            <div
              id="touch-selector-shape-group"
              className="touch-radio-group touch-shape-radio"
              role="group"
              aria-label="Selection shape"
            >
              {SELECTOR_SHAPE_OPTIONS.map(item => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    id={`touch-selector-shape-${item.id}`}
                    className="touch-radio-btn touch-radio-icon-btn"
                    aria-label={item.label}
                    title={item.label}
                    aria-pressed={activeShape === item.id}
                    onClick={() => spaceUiStore.setSelectorShape(item.id)}
                  >
                    <Icon size={17} aria-hidden={true} />
                  </button>
                );
              })}
            </div>
            <span role="separator" aria-orientation="vertical" className="touch-toolbar-sep" />
            <div
              id="touch-selector-morph-group"
              className="touch-toolbar-group"
              role="group"
              aria-label="Selection transform"
            >
              <button
                type="button"
                id="touch-selector-rotate-y"
                className="touch-toolbar-action-btn"
                aria-label="Rotate Y"
                title="Rotate selection around Y axis"
                aria-disabled={!canRotateSelection || undefined}
                onClick={() => {
                  if (!canRotateSelection) return;
                  controller?.rotateActiveToolSelection?.(1, 'y');
                }}
              >
                <span aria-hidden="true">↻</span>Y
              </button>
              <button
                type="button"
                id="touch-selector-rotate-x"
                className="touch-toolbar-action-btn"
                aria-label="Rotate X"
                title="Rotate selection around X axis"
                aria-disabled={!canRotateSelection || undefined}
                onClick={() => {
                  if (!canRotateSelection) return;
                  controller?.rotateActiveToolSelection?.(1, 'x');
                }}
              >
                <span aria-hidden="true">↻</span>X
              </button>
              <button
                type="button"
                id="touch-selector-confirm"
                className="touch-toolbar-action-btn is-confirm"
                aria-label={selector.canModify ? 'Confirm selection actions' : 'Confirm selection'}
                title={selector.canModify ? 'Confirm selection and open actions' : 'Confirm selection'}
                onClick={() => {
                  if (selector.canModify) {
                    spaceUiStore.showSelectorContextMenu({ actionsOnly: true });
                  } else if (canSelectAll) {
                    controller?.selectAllSelectionBlocks?.();
                  } else {
                    controller?.performPrimaryAction?.();
                  }
                }}
              >
                <LiaCheckSolid size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                id="touch-selector-clear"
                className="touch-toolbar-action-btn is-danger"
                aria-label="Clear selection"
                title="Clear selection"
                onClick={() => controller?.clearSelection?.()}
              >
                <LiaTimesSolid size={16} aria-hidden="true" />
              </button>
            </div>
          </>
        ) : null}

        {activeTool === SpecialTool.HAMMER ? (
          <>
            {renderActiveHammerItemControl()}
            {!hammerPlacementActive ? (
              <>
                <span role="separator" aria-orientation="vertical" className="touch-toolbar-sep" />
                <div
                  id="touch-hammer-rotate-group"
                  className="touch-toolbar-group"
                  role="group"
                  aria-label="Rotate item"
                >
                  <button
                    type="button"
                    id="touch-hammer-rotate-y"
                    className="touch-toolbar-action-btn"
                    aria-label="Rotate Y"
                    title="Rotate item around Y axis"
                    onClick={() => controller?.rotateActiveToolSelection?.(1, 'y')}
                  >
                    <span aria-hidden="true">↻</span>Y
                  </button>
                  <button
                    type="button"
                    id="touch-hammer-rotate-x"
                    className="touch-toolbar-action-btn"
                    aria-label="Rotate X"
                    title="Rotate item around X axis"
                    onClick={() => controller?.rotateActiveToolSelection?.(1, 'x')}
                  >
                    <span aria-hidden="true">↻</span>X
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}

        {showsActiveColor ? renderActiveColorControl() : null}

        {activeTool === SpecialTool.MODELING && hasModelingSelection ? (
          <div
            id="touch-modeling-selection-group"
            className="touch-toolbar-group"
            role="group"
            aria-label="Selected decoration"
          >
            <button
              type="button"
              id="touch-modeling-props-btn"
              className="touch-toolbar-action-btn touch-toolbar-text-btn"
              aria-pressed={mobileModelingPropsOpen}
              title="Open decoration properties"
              onClick={() => spaceUiStore.setMobileModelingPropsOpen()}
            >
              Props
            </button>
            <button
              type="button"
              id="touch-modeling-copy-btn"
              className="touch-toolbar-action-btn touch-toolbar-text-btn"
              aria-disabled={!modelingView.editable || undefined}
              title="Duplicate selected decoration"
              onClick={() => {
                if (!modelingView.editable) return;
                controller?.modeling?.duplicate?.();
              }}
            >
              Copy
            </button>
            <button
              type="button"
              id="touch-modeling-delete-btn"
              className="touch-toolbar-action-btn touch-toolbar-text-btn is-danger"
              aria-disabled={!modelingView.editable || undefined}
              title="Delete selected decoration"
              onClick={() => {
                if (!modelingView.editable) return;
                controller?.modeling?.remove?.();
              }}
            >
              Delete
            </button>
            <button
              type="button"
              id="touch-modeling-undo-btn"
              className="touch-toolbar-action-btn touch-toolbar-text-btn"
              aria-disabled={(!modelingView.canUndo || modelingView.isDragging) || undefined}
              title="Undo decoration edit"
              onClick={() => {
                if (!modelingView.canUndo || modelingView.isDragging) return;
                controller?.modeling?.undo?.();
              }}
            >
              Undo
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Minimal on-screen touch gameplay controls: Joystick + LMB + RMB + Space + contextual tool radio groups. */
export function TouchControls() {
  const state = useSpaceUiFields(
    'touchMode',
    'hasStarted',
    'activeModal',
    'apiDocsOpen',
    'selectorContextMenu',
    'entityContextMenu',
    'textCreation',
    'hotbarSlots',
    'selectedHotbarIndex',
    'controller',
    'isFlying',
    'isDriving',
    'wrenchTarget',
    'wrenchGrabActive',
    'hammerPlacementActive',
    'hammerPlacement',
    'selector',
    'brushMicro',
    'hammerMicro',
    'modelingView',
    'selectedColor',
    'selectedColorIndex',
    'selectedMaterialId',
    'paletteColors',
    'selectedInventoryIndex',
    'inventoryRevision',
    'mobileToolDrawerOpen',
    'paletteEditorOpen',
    'mobileModelingPropsOpen',
    'mobileMenuOpen',
    'landscapeBlocked',
  );

  if (
    !state.touchMode
    || !state.hasStarted
    || state.landscapeBlocked
    || state.activeModal
    || state.apiDocsOpen
    || state.selectorContextMenu
    || state.entityContextMenu
    || state.paletteEditorOpen
    || state.textCreation.open
  ) {
    return null;
  }

  const controller = state.controller;
  const activeTool = state.hotbarSlots[state.selectedHotbarIndex]?.value || SpecialTool.SELECTOR;
  const targetEntity = state.wrenchTarget;
  const hasEntityTarget = Boolean(targetEntity);
  const spaceSub = state.isDriving ? 'Boost' : state.isFlying ? 'Up' : 'Jump';
  const showFlyDescend = state.isFlying && !state.isDriving;
  const showContextToolbar = !state.mobileToolDrawerOpen
    && !state.paletteEditorOpen
    && !state.mobileModelingPropsOpen
    && !state.mobileMenuOpen;

  const stopBubble = (event: React.SyntheticEvent) => {
    event.stopPropagation();
  };

  let primarySub = 'Action';
  let secondarySub = 'Alt';
  let onPrimary = () => { controller?.performPrimaryAction?.(); };
  let onSecondary = () => { controller?.performSecondaryAction?.(); };
  let primaryActive = false;
  let secondaryDisabled = false;

  if (activeTool === SpecialTool.SHOVEL) {
    primarySub = 'Break';
    secondarySub = 'Place';
  } else if (activeTool === SpecialTool.SPOON) {
    primarySub = 'Carve';
    secondarySub = 'Place';
  } else if (activeTool === SpecialTool.BRUSH) {
    primarySub = 'Paint';
    secondarySub = 'Dye';
  } else if (activeTool === SpecialTool.SELECTOR) {
    primarySub = 'Select';
    secondarySub = 'Menu';
  } else if (activeTool === SpecialTool.HAMMER) {
    if (state.hammerPlacementActive) {
      primarySub = state.hammerPlacement.actionLabel || 'Place';
      secondarySub = 'Cancel';
      onPrimary = () => { spaceUiStore.confirmHammerPlacement(); };
      onSecondary = () => { spaceUiStore.cancelHammerPlacement(); };
    } else {
      primarySub = 'Preview';
      secondarySub = 'Attach';
      onSecondary = () => { controller?.performPrimaryAction?.({ shiftKey: true }); };
    }
  } else if (activeTool === SpecialTool.WRENCH) {
    primarySub = state.wrenchGrabActive ? 'Drop' : 'Carry';
    primaryActive = state.wrenchGrabActive;
    secondarySub = 'Menu';
    secondaryDisabled = !hasEntityTarget;
    onPrimary = () => { controller?.toggleWrenchGrab?.(); };
    onSecondary = () => {
      if (targetEntity) spaceUiStore.showEntityContextMenu(targetEntity);
    };
  } else if (activeTool === SpecialTool.MODELING) {
    primarySub = 'Select';
    secondarySub = 'Add';
  }

  return (
    <div
      id="touch-controls-layer"
      className="touch-controls-layer"
      role="group"
      aria-label="Touch gameplay controls"
      onPointerDown={stopBubble}
      onMouseDown={stopBubble}
      onContextMenu={event => event.preventDefault()}
    >
      {showContextToolbar ? (
        <ToolContextToolbar
          activeTool={activeTool}
          controller={controller}
          selector={state.selector}
          hammerPlacementActive={state.hammerPlacementActive}
          modelingView={state.modelingView}
          mobileModelingPropsOpen={state.mobileModelingPropsOpen}
          selectedColor={state.selectedColor}
          selectedColorIndex={state.selectedColorIndex}
          selectedMaterialId={state.selectedMaterialId}
          paletteColors={state.paletteColors}
          selectedInventoryIndex={state.selectedInventoryIndex}
          inventoryRevision={state.inventoryRevision}
        />
      ) : null}

      <VirtualJoystick disabled={state.mobileMenuOpen || state.mobileToolDrawerOpen} />

      <div className="touch-right-cluster">
        {showContextToolbar ? (
          <TouchGridRadioGroup
            activeTool={activeTool}
            controller={controller}
            selectorMicro={state.selector.micro}
            brushMicro={state.brushMicro}
            hammerMicro={state.hammerMicro}
            hammerPlacementActive={state.hammerPlacementActive}
          />
        ) : null}
        <div className={`touch-primary-pad${showFlyDescend ? ' is-flying' : ''}`}>
          <button
            type="button"
            id="touch-primary-action"
            className={`touch-btn touch-action-primary${primaryActive ? ' is-active' : ''}`}
            aria-label={`LMB: ${primarySub}`}
            onClick={onPrimary}
          >
            <span className="touch-key-tag">LMB</span>
            <span className="touch-key-sub">{primarySub}</span>
          </button>
          <button
            type="button"
            id="touch-secondary-action"
            className="touch-btn touch-action-secondary"
            disabled={secondaryDisabled}
            aria-label={`RMB: ${secondarySub}`}
            onClick={onSecondary}
          >
            <span className="touch-key-tag">RMB</span>
            <span className="touch-key-sub">{secondarySub}</span>
          </button>
          {showFlyDescend ? (
            <HoldKeyButton
              id="touch-fly-descend-btn"
              code="ShiftLeft"
              label={(
                <>
                  <span className="touch-key-tag">DOWN</span>
                  <span className="touch-key-sub">Descend</span>
                </>
              )}
              ariaLabel="DOWN: Descend"
              className="touch-action-descend"
            />
          ) : null}
          <HoldKeyButton
            id="touch-jump-btn"
            code="Space"
            label={(
              <>
                <span className="touch-key-tag">SPACE</span>
                <span className="touch-key-sub">{spaceSub}</span>
              </>
            )}
            ariaLabel={`SPACE: ${spaceSub}`}
            className="touch-action-jump"
          />
        </div>
      </div>
    </div>
  );
}

export function LandscapeOrientationGate() {
  const { touchMode, landscapeBlocked } = useSpaceUiFields('touchMode', 'landscapeBlocked');
  const [lockHint, setLockHint] = useState(false);

  useEffect(() => {
    if (!landscapeBlocked) setLockHint(false);
  }, [landscapeBlocked]);

  if (!touchMode || !landscapeBlocked) return null;

  const canLock = canRequestLandscapeOrientationLock();

  const handleEnterLandscape = async () => {
    const locked = await requestLandscapeOrientationLock();
    if (!locked) {
      setLockHint(true);
    }
  };

  return (
    <div
      id="landscape-orientation-gate"
      className="landscape-orientation-gate"
      role="dialog"
      aria-modal="true"
      aria-labelledby="landscape-gate-title"
      aria-describedby="landscape-gate-desc"
      onPointerDown={event => event.stopPropagation()}
      onMouseDown={event => event.stopPropagation()}
      onContextMenu={event => event.preventDefault()}
    >
      <div className="landscape-gate-card">
        <div className="landscape-gate-icon" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="60" height="60" fill="none">
            <rect x="20" y="10" width="24" height="44" rx="4" stroke="currentColor" strokeWidth="2.5" />
            <line x1="29" y1="48" x2="35" y2="48" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M50 22a18 18 0 0 1-5 24" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
            <path d="M53 26l-3-5-5 3" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
        <h2 id="landscape-gate-title" className="landscape-gate-title">Rotate to Landscape</h2>
        <p id="landscape-gate-desc" className="landscape-gate-desc">
          Mobile mode requires landscape orientation. Turn your device sideways to continue.
        </p>
        {canLock ? (
          <button
            type="button"
            id="landscape-lock-btn"
            className="start-btn landscape-lock-btn"
            onClick={() => { void handleEnterLandscape(); }}
          >
            Enter Landscape
          </button>
        ) : null}
        {lockHint ? (
          <p className="landscape-gate-hint" role="status">
            Auto-rotation is unavailable in this browser. Rotate your device sideways and unlock screen rotation if needed.
          </p>
        ) : null}
      </div>
    </div>
  );
}

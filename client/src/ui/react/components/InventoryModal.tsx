import { MICRO_SIZE } from '@entropydrop/space-engine/voxel/MicroGrid.ts';
import { SPACE_LOCAL_SESSION } from '../../../bootstrap/SpaceFeatures.ts';
import { OnlineSpaceNotice } from './OnlineSpaceNotice.tsx';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  LiaDownloadSolid,
  LiaHeartSolid,
  LiaHeart,
  LiaTrashAltSolid,
  LiaAngleLeftSolid,
  LiaAngleRightSolid,
  LiaStoreAltSolid,
  LiaBoxesSolid,
  LiaCloudUploadAltSolid,
  LiaCopySolid,
  LiaFileExportSolid,
  LiaFileImportSolid,
  LiaCubeSolid,
  LiaFileUploadSolid,
} from 'react-icons/lia';
import { InventoryThumbnailRenderer } from '../../../engine/render/InventoryThumbnailRenderer.ts';
import {
  MAX_MODEL_RESOURCE_BYTES,
  MAX_MODEL_RESOURCE_FILES,
  MAX_STL_FILE_BYTES,
  MODEL_TEXTURE_ERROR_CODE,
  DEFAULT_MODEL_IMPORT_SIZE_BLOCKS,
  isSupportedModelFilename,
  parse3DModelData,
} from '../../../engine/voxel/STLVoxelizer.ts';
import {
  extractModelArchive,
  MAX_MODEL_ARCHIVE_BYTES,
} from '../../../engine/voxel/ModelImportArchive.ts';
import { gradientCss, normalizePaletteEntry } from '@entropydrop/space-engine/voxel/Palette.ts';
import {
  decodeInventoryResource,
  inventoryResourcePreviewItem,
  MAX_BACKPACK_SLOTS_PER_CATEGORY,
  MAX_BACKPACK_ITEM_SLOTS,
} from '@entropydrop/space-engine/storage/InventoryProtobuf.ts';
import { spaceUiStore } from '../store/SpaceUiStore.ts';
import { useSpaceUi, useSpaceUiFields } from '../store/useSpaceUi.ts';
import {
  SpaceMarketError,
  type SpaceMarketQuota,
  type SpaceMarketResource,
  type SpaceMarketSort,
} from '../../../bootstrap/SpaceMarketClient.ts';

export type InventoryCategory = 'item' | 'blockset' | 'entity' | 'colorset';

export function PixelCopyIcon() {
  return <LiaCopySolid size={14} style={{ display: 'block' }} />;
}

export function PixelExportIcon() {
  return <LiaFileExportSolid size={14} style={{ display: 'block' }} />;
}

export function PixelDeleteIcon() {
  return <LiaTrashAltSolid size={14} style={{ display: 'block' }} />;
}

export function PixelPublishIcon() {
  return <LiaCloudUploadAltSolid size={14} style={{ display: 'block' }} />;
}

export function PixelDownloadIcon() {
  return <LiaDownloadSolid size={14} style={{ display: 'block' }} />;
}

export function PixelHeartIcon() {
  return <LiaHeartSolid size={14} style={{ display: 'block' }} />;
}

function ImportProtobufButton({ category }: { category: InventoryCategory | 'items' }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".edpb,.pb,application/x-protobuf"
        hidden
        onChange={event => {
          spaceUiStore.importInventoryFile(category, event.target.files?.[0] || null);
          event.target.value = '';
        }}
      />
      <button
        type="button"
        className="backpack-section-btn"
        onClick={() => input.current?.click()}
      >
        <LiaFileImportSolid size={15} style={{ marginRight: 4, display: 'inline', verticalAlign: 'text-bottom' }} />
        Import Protobuf
      </button>
    </>
  );
}

function Import3DModelPopover() {
  const controller = useSpaceUi(state => state.controller);
  const [isOpen, setIsOpen] = useState(false);
  const [precision, setPrecision] = useState(1);
  const [sizeBlocks, setSizeBlocks] = useState(DEFAULT_MODEL_IMPORT_SIZE_BLOCKS);
  const [file, setFile] = useState<File | null>(null);
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const [resourceFiles, setResourceFiles] = useState<File[]>([]);
  const [status, setStatus] = useState('No file selected');
  const workerRef = useRef<Worker | null>(null);
  const timeoutRef = useRef<number | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const stopWorker = () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
  };
  useEffect(() => stopWorker, []);

  // Close on outside click or ESC
  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: Event) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setIsOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  const importModel = async () => {
    if (workerRef.current) {
      stopWorker();
      setStatus('Import cancelled');
      return;
    }
    if (!file && !archiveFile) { setStatus('Choose a model ZIP or model file first'); return; }
    if (archiveFile && archiveFile.size > MAX_MODEL_ARCHIVE_BYTES) {
      setStatus(`Error: ZIP archives are limited to ${MAX_MODEL_ARCHIVE_BYTES / (1024 * 1024)} MiB`);
      return;
    }
    if (file && !isSupportedModelFilename(file.name)) { setStatus('Error: Only .fbx, .glb, .gltf, and .stl model files are supported'); return; }
    if (file && file.size > MAX_STL_FILE_BYTES) { setStatus(`Error: Model files are limited to ${MAX_STL_FILE_BYTES / (1024 * 1024)} MiB`); return; }
    if (!archiveFile && resourceFiles.length > MAX_MODEL_RESOURCE_FILES) {
      setStatus(`Error: A model may use at most ${MAX_MODEL_RESOURCE_FILES} resource files`);
      return;
    }
    const resourceBytes = resourceFiles.reduce((total, resource) => total + resource.size, 0);
    if (!archiveFile && resourceBytes > MAX_MODEL_RESOURCE_BYTES) {
      setStatus(`Error: Model resources are limited to ${MAX_MODEL_RESOURCE_BYTES / (1024 * 1024)} MiB total`);
      return;
    }
    if (!sizeBlocks || sizeBlocks < 1) { setStatus('Error: size in standard blocks must be at least 1'); return; }
    try {
      let buffer: ArrayBuffer;
      let resources: { name: string; buffer: ArrayBuffer; mimeType?: string }[];
      let modelName: string;
      if (archiveFile) {
        setStatus(`Extracting ${archiveFile.name}…`);
        const archive = await extractModelArchive(await archiveFile.arrayBuffer());
        buffer = archive.model.buffer;
        resources = archive.resources;
        modelName = archive.model.name;
      } else {
        if (!file) throw new Error('Model file is missing');
        setStatus(`Reading ${file.name}${resourceFiles.length ? ` and ${resourceFiles.length} resource file${resourceFiles.length === 1 ? '' : 's'}` : ''}…`);
        [buffer, resources] = await Promise.all([
          file.arrayBuffer(),
          Promise.all(resourceFiles.map(async resource => ({
            name: resource.webkitRelativePath || resource.name,
            buffer: await resource.arrayBuffer(),
            mimeType: resource.type || undefined,
          }))),
        ]);
        modelName = file.webkitRelativePath || file.name;
      }
      const worker = new Worker(new URL('../../../engine/voxel/STLImportWorker.ts', import.meta.url), { type: 'module' });
      workerRef.current = worker;
      timeoutRef.current = window.setTimeout(() => {
        if (workerRef.current === worker) {
          stopWorker();
          setStatus('Error: 3D model import exceeded the 120 second processing limit');
        }
      }, 120000);
      let retriedTextureDecodeOnMainThread = false;
      worker.onmessage = async event => {
        if (workerRef.current !== worker) return;
        if (!event.data?.ok
          && event.data?.code === MODEL_TEXTURE_ERROR_CODE
          && !retriedTextureDecodeOnMainThread
          && /\.(?:fbx|glb|gltf)$/i.test(modelName)) {
          retriedTextureDecodeOnMainThread = true;
          setStatus(`Worker could not read ${modelName} textures; retrying browser image decode…`);
          try {
            // Safari and a few embedded browsers cannot decode images inside a
            // module worker, but can decode the same glTF texture on the page.
            // Keep voxelization in the worker after this compatibility parse.
            const triangles = await parse3DModelData(buffer, modelName, resources);
            if (workerRef.current !== worker) return;
            worker.postMessage({ triangles, sizeBlocks, precision, color: controller?.selectedColor ?? 0xf2a93b });
          } catch (error: any) {
            stopWorker();
            setStatus(`Error: ${error?.message || String(error)}`);
          }
          return;
        }
        try {
          if (!event.data?.ok) throw new Error(event.data?.error || 'Model worker failed');
          const result = event.data.result;
          const sizeLabel = `prec ${precision} · size ${sizeBlocks} blocks`;
          const slot = controller?.importBlockSetToInventory?.(result.blocks, `${modelName} @${sizeLabel}`);
          if (!slot || !controller) throw new Error('Item inventory is full');
          const index = controller.inventories.item.items.indexOf(slot);
          setStatus(`OK: ${result.blocks.length} voxels (${result.size.sx}×${result.size.sy}×${result.size.sz}) · ${sizeLabel} → item slot ${index + 1}`);
          spaceUiStore.syncInventoryState();
          spaceUiStore.showToast(`Imported "${modelName}" to Item slot ${index + 1}`);
          setTimeout(() => setIsOpen(false), 1200);
        } catch (error: any) {
          setStatus(`Error: ${error?.message || String(error)}`);
        } finally {
          stopWorker();
        }
      };
      worker.onerror = event => { stopWorker(); setStatus(`Error: ${event.message || 'Model worker crashed'}`); };
      if (workerRef.current !== worker) return;
      setStatus(`Voxelizing ${modelName} in background…`);
      worker.postMessage({
        buffer,
        filename: modelName,
        resources,
        sizeBlocks,
        precision,
        color: controller?.selectedColor ?? 0xf2a93b
      });
    } catch (error: any) {
      stopWorker();
      setStatus(`Error: ${error?.message || String(error)}`);
    }
  };

  return (
    <div className="stl-import-anchor" ref={popoverRef}>
      <button
        type="button"
        className={`backpack-section-btn ${isOpen ? 'active' : ''}`}
        title="Import 3D Model (.zip / .fbx / .glb / .gltf / .stl)"
        onClick={() => setIsOpen(!isOpen)}
      >
        <LiaCubeSolid size={15} style={{ marginRight: 4, display: 'inline', verticalAlign: 'text-bottom' }} />
        Import 3D Model
      </button>

      {isOpen && (
        <div className="stl-popover-container" onClick={e => e.stopPropagation()}>
          {/* Header */}
          <div className="stl-popover-header">
            <div className="stl-popover-title">
              <LiaCubeSolid size={18} className="stl-title-icon" />
              <span>Import 3D Model</span>
            </div>
            <button
              type="button"
              className="icon-btn stl-popover-close"
              title="Close"
              onClick={() => setIsOpen(false)}
            >
              ✕
            </button>
          </div>

          <div className="stl-popover-sub">
            Convert a 3D mesh and its material colors or textures into a voxel block set.
          </div>

          <div className="model-import-guide" aria-label="Supported model upload formats">
            <div className="model-import-guide-row">
              <span className="model-import-format">GLB</span>
              <span>Upload one self-contained <code>.glb</code> file. This is the simplest and recommended option.</span>
            </div>
            <div className="model-import-guide-row">
              <span className="model-import-format">ZIP</span>
              <span>
                Include exactly one <code>.fbx</code> or <code>.gltf</code> model, plus every referenced
                <code> .bin</code> and texture file. Keep the original relative folder structure.
              </span>
            </div>
            <div className="model-import-guide-row">
              <span className="model-import-format">OTHER</span>
              <span>
                Direct <code>.fbx</code>, <code>.gltf</code>, and <code>.stl</code> uploads are also supported.
                Select external resources together with the model when needed.
              </span>
            </div>
            <div className="model-import-limits">
              One model per import · model up to {MAX_STL_FILE_BYTES / (1024 * 1024)} MiB · ZIP up to{' '}
              {MAX_MODEL_ARCHIVE_BYTES / (1024 * 1024)} MiB compressed · at most {MAX_MODEL_RESOURCE_FILES}{' '}
              resources / {MAX_MODEL_RESOURCE_BYTES / (1024 * 1024)} MiB total
            </div>
          </div>

          {/* Form Fields */}
          <div className="stl-popover-body">
            {/* Precision */}
            <div className="stl-field-group">
              <div className="stl-field-label">Voxel Precision</div>
              <div className="stl-toggle-group">
                <button
                  type="button"
                  className={`stl-toggle-option ${precision === MICRO_SIZE ? 'active' : ''}`}
                  onClick={() => setPrecision(MICRO_SIZE)}
                >
                  0.125 (8×8×8 Micro)
                </button>
                <button
                  type="button"
                  className={`stl-toggle-option ${precision === 1 ? 'active' : ''}`}
                  onClick={() => setPrecision(1)}
                >
                  1.0 (Standard)
                </button>
              </div>
            </div>

            {/* Size */}
            <div className="stl-field-group">
              <div className="stl-field-label">Size (Largest Axis)</div>
              <div className="stl-size-row-inner">
                <input
                  type="number"
                  id="stl-size-blocks"
                  className="stl-number-input"
                  value={sizeBlocks}
                  min={1}
                  max={256}
                  step={1}
                  required
                  onChange={e => setSizeBlocks(Number(e.target.value))}
                />
                <span className="stl-size-unit">blocks</span>
              </div>
              <div className="stl-field-hint">Target size in 1×1×1 standard blocks (1-256)</div>
            </div>

            {/* File Dropzone */}
            <div className="stl-field-group">
              <div className="stl-field-label">Model package or file</div>
              <div
                className={`stl-dropzone ${file || archiveFile ? 'has-file' : ''}`}
                onClick={() => fileInputRef.current?.click()}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  id="stl-file-input"
                  accept=".zip,.fbx,.glb,.gltf,.stl,.bin,.png,.jpg,.jpeg,.webp,.avif,.bmp"
                  multiple
                  hidden
                  onChange={event => {
                    const selected = Array.from(event.target.files || []);
                    const archives = selected.filter(candidate => /\.zip$/i.test(candidate.name));
                    const models = selected.filter(candidate => isSupportedModelFilename(candidate.name));
                    const nextArchive = archives.length === 1 && selected.length === 1 ? archives[0] : null;
                    const next = archives.length === 0 && models.length === 1 ? models[0] : null;
                    const nextResources = next ? selected.filter(candidate => candidate !== next) : [];
                    setFile(next);
                    setArchiveFile(nextArchive);
                    setResourceFiles(nextResources);
                    const resourceBytes = nextResources.reduce((total, resource) => total + resource.size, 0);
                    setStatus(
                      nextArchive && nextArchive.size > MAX_MODEL_ARCHIVE_BYTES
                        ? `Error: ${nextArchive.name} exceeds ${MAX_MODEL_ARCHIVE_BYTES / (1024 * 1024)} MiB limit`
                        : nextArchive
                          ? `Ready: ${nextArchive.name} (model package)`
                      : next && next.size > MAX_STL_FILE_BYTES
                        ? `Error: ${next.name} exceeds ${MAX_STL_FILE_BYTES / (1024 * 1024)} MiB limit`
                        : nextResources.length > MAX_MODEL_RESOURCE_FILES
                          ? `Error: Select at most ${MAX_MODEL_RESOURCE_FILES} resource files`
                          : resourceBytes > MAX_MODEL_RESOURCE_BYTES
                            ? `Error: Resources exceed ${MAX_MODEL_RESOURCE_BYTES / (1024 * 1024)} MiB total`
                        : next
                          ? `Ready: ${next.name}${nextResources.length ? ` + ${nextResources.length} resource file${nextResources.length === 1 ? '' : 's'}` : ''}`
                          : selected.length > 0
                            ? archives.length > 0
                              ? 'Error: Select one ZIP by itself, or select one model with its resources'
                              : models.length > 1
                              ? 'Error: Select exactly one model file; the remaining files must be resources'
                              : 'Error: Include one .fbx, .glb, .gltf, or .stl model file'
                            : 'No file selected'
                    );
                  }}
                />
                <LiaFileUploadSolid size={20} className="stl-dropzone-icon" />
                <div className="stl-dropzone-text">
                  {archiveFile ? (
                    <span className="stl-selected-name">
                      {archiveFile.name} ({(archiveFile.size / 1024).toFixed(1)} KB ZIP)
                    </span>
                  ) : file ? (
                    <span className="stl-selected-name">
                      {file.name} ({(file.size / 1024).toFixed(1)} KB)
                      {resourceFiles.length > 0 && ` + ${resourceFiles.length} resource${resourceFiles.length === 1 ? '' : 's'}`}
                    </span>
                  ) : (
                    <span>Choose .zip / .glb, or one model with its resources</span>
                  )}
                </div>
              </div>
            </div>

            {/* Status Feedback */}
            {status && (
              <div
                id="stl-import-status"
                className={`stl-import-status-bar ${
                  status.startsWith('Error') ? 'error' : status.startsWith('OK') ? 'success' : ''
                }`}
              >
                {status}
              </div>
            )}

            {/* Actions */}
            <div className="stl-popover-actions">
              <button
                type="button"
                className="backpack-section-btn"
                onClick={() => setIsOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                id="stl-import-btn"
                className="backpack-section-btn primary mc-btn-green"
                onClick={importModel}
                disabled={!file && !archiveFile}
              >
                {workerRef.current ? 'Cancel' : 'Import & Voxelize'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function EmptySlot({ index, label }: { index?: number; label: string }) {
  return (
    <div className="inventory-card backpack-item backpack-item-empty">
      <div className="backpack-slot-preview-box empty">
        {index !== undefined && <span className="backpack-slot-index">#{index + 1}</span>}
        <span className="backpack-slot-empty-icon">+</span>
      </div>
      <div className="backpack-item-details">
        <div className="backpack-item-meta">{label}</div>
      </div>
    </div>
  );
}

function EmptyColorSetSlot() {
  return (
    <div className="inventory-card backpack-item colorset-card colorset-empty-card">
      <div className="colorset-empty-content">
        <span className="backpack-slot-empty-icon">+</span>
        <span className="backpack-item-meta">Empty color set</span>
      </div>
    </div>
  );
}

function InventoryItemCard({
  category,
  index,
  item,
  isHotbar,
  touchMode = false,
  isSelected = false,
  isSwapSource = false,
  onSlotTap,
  onPublish,
  draggedIndex,
  dragOverIndex,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: {
  category: 'item' | 'blockset' | 'entity';
  index: number;
  item: any;
  isHotbar?: boolean;
  touchMode?: boolean;
  isSelected?: boolean;
  isSwapSource?: boolean;
  onSlotTap?: (index: number) => void;
  onPublish: (category: InventoryCategory, item: any) => void;
  draggedIndex?: number | null;
  dragOverIndex?: number | null;
  onDragStart?: (e: React.DragEvent, index: number) => void;
  onDragOver?: (e: React.DragEvent, index: number) => void;
  onDragLeave?: () => void;
  onDrop?: (e: React.DragEvent, index: number) => void;
  onDragEnd?: () => void;
}) {
  const { controller, inventoryRevision } = useSpaceUiFields('controller', 'inventoryRevision');
  const fallback = category === 'item' ? `Item ${index + 1}` : category === 'blockset' ? `Block set ${index + 1}` : `Entity ${index + 1}`;
  const itemKind = item?.kind === 'item' ? (item.blockSet && item.entityList?.length ? 'mixed' : item.blockSet ? 'blockset' : 'entity') : item?.kind || 'item';
  const name = controller?.inventoryItemName?.(category, item, index) || item?.name || item?.rootComponentId || fallback;
  const count = item ? (item.blockCount || item.blocks?.length || 0) : 0;
  const thumbnailRenderer = InventoryThumbnailRenderer.getInstance();
  React.useSyncExternalStore(thumbnailRenderer.subscribe, thumbnailRenderer.getRevision, thumbnailRenderer.getRevision);
  const thumbnail = item ? thumbnailRenderer.getThumbnail(item, isHotbar ? 144 : 96, inventoryRevision) : null;
  const isDragging = draggedIndex === index;
  const isDragOver = dragOverIndex === index;

  return (
    <div
      className={`backpack-slot-card group ${item ? 'filled' : 'empty'} ${isHotbar ? 'hotbar-slot' : 'storage-slot'} ${isDragging ? 'dragging' : ''} ${isDragOver ? 'drag-over' : ''} ${isSelected ? 'is-selected' : ''} ${isSwapSource ? 'is-swap-source' : ''}`}
      data-category={category}
      data-slot-index={index}
      onClick={touchMode ? () => onSlotTap?.(index) : undefined}
      onDragStart={e => {
        if (touchMode) {
          e.preventDefault();
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.tagName === 'INPUT' || target?.closest('.backpack-slot-name-row')) {
          e.preventDefault();
          return;
        }
        onDragStart?.(e, index);
      }}
      onDragOver={e => onDragOver?.(e, index)}
      onDragLeave={onDragLeave}
      onDrop={e => onDrop?.(e, index)}
      onDragEnd={onDragEnd}
      title={item ? `${name} (Slot #${index + 1}${isHotbar ? ' · Hotbar' : ''})${touchMode ? ' · Tap for actions' : ' · Drag to reorder'}` : `Empty slot #${index + 1}`}
    >
      <div className="backpack-slot-thumb-container" draggable={!touchMode && Boolean(item)}>
        <span className={`backpack-slot-index ${isHotbar ? 'hotbar-badge' : ''}`}>#{index + 1}</span>
        {thumbnail ? (
          <img className="inv-slot-thumb" src={thumbnail} alt={name || fallback} draggable={false} />
        ) : item ? (
          <span className="backpack-slot-empty-icon">{itemKind === 'blockset' ? 'B' : itemKind === 'entity' ? 'E' : '+'}</span>
        ) : (
          <span className="backpack-slot-empty-icon">+</span>
        )}
        {count > 0 && <span className="backpack-slot-count">{count}</span>}

        {item && !touchMode && (
          <div className="backpack-slot-edge-actions" onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className="backpack-pixel-btn publish"
              title={SPACE_LOCAL_SESSION ? 'Publish in Space Online' : 'Publish to market (AGPL-3.0)'}
              aria-label={SPACE_LOCAL_SESSION ? 'Publish item online' : 'Publish item to market'}
              onClick={() => onPublish(category, item)}
            >
              <PixelPublishIcon />
            </button>
            <button
              type="button"
              className="backpack-pixel-btn"
              title="Copy item"
              aria-label="Copy item"
              onClick={() => spaceUiStore.copyInventoryItem(category, index)}
            >
              <PixelCopyIcon />
            </button>
            <button
              type="button"
              className="backpack-pixel-btn"
              title="Export Protobuf"
              aria-label="Export Protobuf"
              onClick={() => spaceUiStore.downloadProtobuf(
                spaceUiStore.inventoryProtobufFilename(name, fallback),
                controller?.encodeInventoryItem?.(category, item)
              )}
            >
              <PixelExportIcon />
            </button>
            <button
              type="button"
              className="backpack-pixel-btn danger"
              title="Delete item"
              aria-label="Delete item"
              onClick={() => spaceUiStore.deleteInventoryItem(category, index)}
            >
              <PixelDeleteIcon />
            </button>
          </div>
        )}
      </div>

      <span className={`backpack-item-kind ${itemKind}`}>
        {itemKind === 'blockset' ? 'Block Set' : itemKind === 'entity' ? 'Entity' : itemKind === 'mixed' ? 'Mixed' : 'Item'}
      </span>

      <div
        className="backpack-slot-name-row"
        draggable={false}
        onClick={e => e.stopPropagation()}
        onMouseDown={e => e.stopPropagation()}
        onDragStart={e => {
          e.stopPropagation();
          e.preventDefault();
        }}
      >
        {item ? (
          <input
            type="text"
            className="backpack-item-name-input"
            value={item.name ?? ''}
            placeholder={category === 'entity' ? item.rootComponentId || fallback : fallback}
            aria-label={`${category} slot ${index + 1} name`}
            draggable={false}
            onMouseDown={e => e.stopPropagation()}
            onDragStart={e => {
              e.stopPropagation();
              e.preventDefault();
            }}
            onChange={event => spaceUiStore.renameInventoryItem(category, index, event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
            title="Click to edit name"
          />
        ) : (
          <span className="backpack-slot-empty-label">Empty</span>
        )}
      </div>
    </div>
  );
}

function InventorySlotsRow({ items, onPublish }: {
  items: any[];
  onPublish: (category: InventoryCategory, item: any) => void;
}) {
  const { touchMode, controller, selectedInventoryIndex } = useSpaceUiFields('touchMode', 'controller', 'selectedInventoryIndex');
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [selectedSlotIndex, setSelectedSlotIndex] = useState<number | null>(null);
  const [swapSourceIndex, setSwapSourceIndex] = useState<number | null>(null);
  const storageGridRef = useRef<HTMLDivElement>(null);

  const selectedItem = selectedSlotIndex !== null ? items[selectedSlotIndex] : null;
  const activeSelectionIndex = selectedItem ? selectedSlotIndex : null;
  const selectedFallback = activeSelectionIndex !== null ? `Item ${activeSelectionIndex + 1}` : '';
  const selectedName = selectedItem && activeSelectionIndex !== null
    ? (controller?.inventoryItemName?.('item', selectedItem, activeSelectionIndex) || selectedItem?.name || selectedItem?.rootComponentId || selectedFallback)
    : '';

  const handleSlotTap = (index: number) => {
    if (swapSourceIndex !== null) {
      if (swapSourceIndex === index) {
        setSwapSourceIndex(null);
        return;
      }
      spaceUiStore.swapInventorySlots('item', swapSourceIndex, index);
      spaceUiStore.showToast(`Swapped slot #${swapSourceIndex + 1} with #${index + 1}`);
      setSwapSourceIndex(null);
      setSelectedSlotIndex(index);
      return;
    }
    if (!items[index]) {
      setSelectedSlotIndex(null);
      return;
    }
    setSelectedSlotIndex(current => current === index ? null : index);
  };

  const handleEquipOrMoveToHotbar = () => {
    if (activeSelectionIndex === null || !selectedItem) return;
    if (activeSelectionIndex < 9) {
      spaceUiStore.selectInventorySlot(activeSelectionIndex);
      spaceUiStore.toggleInventoryModal(false);
      return;
    }
    const emptyHotbar = Array.from({ length: 9 }, (_, i) => i).find(i => !items[i]);
    const targetHotbar = emptyHotbar !== undefined
      ? emptyHotbar
      : (selectedInventoryIndex >= 0 && selectedInventoryIndex < 9 ? selectedInventoryIndex : 0);
    spaceUiStore.swapInventorySlots('item', activeSelectionIndex, targetHotbar);
    spaceUiStore.selectInventorySlot(targetHotbar);
    setSelectedSlotIndex(targetHotbar);
    spaceUiStore.showToast(`Moved "${selectedName}" to Hotbar #${targetHotbar + 1}`);
  };

  const renderSlot = (index: number, isHotbar: boolean) => (
    <InventoryItemCard
      key={index}
      category="item"
      index={index}
      item={items[index]}
      isHotbar={isHotbar}
      touchMode={touchMode}
      isSelected={touchMode && activeSelectionIndex === index}
      isSwapSource={touchMode && swapSourceIndex === index}
      onSlotTap={handleSlotTap}
      onPublish={onPublish}
      draggedIndex={draggedIndex}
      dragOverIndex={dragOverIndex}
      onDragStart={event => {
        event.dataTransfer.setData('application/x-space-inventory-slot', String(index));
        event.dataTransfer.effectAllowed = 'move';
        setDraggedIndex(index);
      }}
      onDragOver={event => {
        if (draggedIndex !== null) {
          event.preventDefault();
          setDragOverIndex(index);
        }
      }}
      onDragLeave={() => setDragOverIndex(null)}
      onDrop={event => {
        event.preventDefault();
        if (draggedIndex !== null) spaceUiStore.swapInventorySlots('item', draggedIndex, index);
        setDraggedIndex(null);
        setDragOverIndex(null);
      }}
      onDragEnd={() => {
        setDraggedIndex(null);
        setDragOverIndex(null);
      }}
    />
  );

  return (
    <div className="backpack-slots-container">
      {touchMode && (swapSourceIndex !== null || (activeSelectionIndex !== null && selectedItem)) ? (
        <div id="backpack-touch-action-bar" className="backpack-touch-action-bar" role="region" aria-label="Selected slot actions">
          {swapSourceIndex !== null ? (
            <>
              <span className="backpack-touch-action-label">Tap any slot to swap with #{swapSourceIndex + 1}</span>
              <button
                type="button"
                className="backpack-section-btn"
                onClick={() => setSwapSourceIndex(null)}
              >
                Cancel
              </button>
            </>
          ) : activeSelectionIndex !== null && selectedItem ? (
            <>
              <span className="backpack-touch-action-label" title={selectedName}>
                #{activeSelectionIndex + 1} · {selectedName}
              </span>
              <div className="backpack-touch-action-buttons">
                <button
                  type="button"
                  id="backpack-touch-equip-btn"
                  className="backpack-section-btn primary"
                  onClick={handleEquipOrMoveToHotbar}
                >
                  {activeSelectionIndex < 9 ? 'Use' : 'To Hotbar'}
                </button>
                <button
                  type="button"
                  id="backpack-touch-swap-btn"
                  className="backpack-section-btn"
                  onClick={() => setSwapSourceIndex(activeSelectionIndex)}
                >
                  Swap
                </button>
                <button
                  type="button"
                  className="backpack-pixel-btn publish"
                  title={SPACE_LOCAL_SESSION ? 'Publish in Space Online' : 'Publish to market (AGPL-3.0)'}
                  aria-label={SPACE_LOCAL_SESSION ? 'Publish item online' : 'Publish item to market'}
                  onClick={() => onPublish('item', selectedItem)}
                >
                  <PixelPublishIcon />
                </button>
                <button
                  type="button"
                  className="backpack-pixel-btn"
                  title="Copy item"
                  aria-label="Copy item"
                  onClick={() => spaceUiStore.copyInventoryItem('item', activeSelectionIndex)}
                >
                  <PixelCopyIcon />
                </button>
                <button
                  type="button"
                  className="backpack-pixel-btn"
                  title="Export Protobuf"
                  aria-label="Export Protobuf"
                  onClick={() => spaceUiStore.downloadProtobuf(
                    spaceUiStore.inventoryProtobufFilename(selectedName, selectedFallback),
                    controller?.encodeInventoryItem?.('item', selectedItem)
                  )}
                >
                  <PixelExportIcon />
                </button>
                <button
                  type="button"
                  className="backpack-pixel-btn danger"
                  title="Delete item"
                  aria-label="Delete item"
                  onClick={() => {
                    spaceUiStore.deleteInventoryItem('item', activeSelectionIndex);
                    setSelectedSlotIndex(null);
                  }}
                >
                  <PixelDeleteIcon />
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      <div
        className="backpack-section-subgroup hotbar-group"
        onWheel={event => {
          if (storageGridRef.current) {
            storageGridRef.current.scrollTop += event.deltaY;
          }
        }}
      >
        <div className="backpack-subgroup-header">
          <div className="backpack-hotbar-label-group">
            <span className="backpack-hotbar-badge">HOTBAR</span>
          </div>
          {touchMode ? <span className="backpack-subgroup-hint">Swipe Slots 1–9</span> : null}
        </div>
        <div className="backpack-slots-row hotbar-grid">
          {Array.from({ length: 9 }, (_, index) => renderSlot(index, true))}
        </div>
      </div>

      <div className="backpack-section-subgroup storage-group">
        <div className="backpack-subgroup-header">
          <div className="backpack-storage-label-group">
            <span className="backpack-storage-label">Backpack Storage · Slots 10–198</span>
          </div>
          <span className="backpack-subgroup-hint">
            {touchMode
              ? 'Tap a slot to equip, swap, or manage'
              : 'Scroll down for storage · Drag items to swap with hotbar'}
          </span>
        </div>
        <div className="backpack-items-grid backpack-storage-grid" id="inventory-grid" ref={storageGridRef}>
          {Array.from({ length: MAX_BACKPACK_ITEM_SLOTS - 9 }, (_, offset) => renderSlot(offset + 9, false))}
        </div>
      </div>
    </div>
  );
}

function ColorSetCard({
  index,
  item,
  totalCount,
  onPublish,
}: {
  index: number;
  item: any;
  totalCount?: number;
  onPublish: (category: InventoryCategory, item: any) => void;
}) {
  const state = useSpaceUiFields('controller', 'activeColorSetId', 'inventoryRevision');
  const controller = state.controller;
  const fallback = `Color set ${index + 1}`;
  const name = typeof item?.name === 'string' ? item.name : (controller?.inventoryItemName?.('colorset', item, index) || fallback);
  const isOnlyColorSet = totalCount !== undefined
    ? totalCount <= 1
    : ((controller?.inventories?.colorset?.items || []) as any[]).filter(Boolean).length <= 1;

  if (!item.id) {
    item.id = typeof globalThis.crypto?.randomUUID === 'function'
      ? `cs_${globalThis.crypto.randomUUID()}`
      : `cs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }

  const isCurrent = Boolean(
    state.activeColorSetId ? state.activeColorSetId === item.id : index === 0
  );

  return (
    <div
      className={`inventory-card backpack-item colorset-card ${isCurrent ? 'active' : ''}`}
      onClick={() => {
        spaceUiStore.applyColorSetToPalette(item);
        spaceUiStore.showToast(`Applied color set "${name || fallback}" to palette`);
      }}
    >
      <div className="colorset-colors-row">
        {(item.entries || []).slice(0, 9).map((value: any, colorIndex: number) => {
          const entry = normalizePaletteEntry(value, name);
          return (
            <button
              type="button"
              key={colorIndex}
              className="colorset-cell-swatch"
              style={{ background: gradientCss(entry.stops) }}
              title={`Edit palette ${colorIndex + 1} · ${entry.stops.length > 1 ? `${entry.stops.length}-stop gradient` : entry.hex}`}
              onClick={event => {
                event.stopPropagation();
                spaceUiStore.applyColorSetToPalette(item);
                spaceUiStore.selectPresetColor(colorIndex);
                spaceUiStore.toggleInventoryModal(false);
                spaceUiStore.openColorPicker();
              }}
            />
          );
        })}
      </div>

      <div className="colorset-card-bottom">
        <input
          type="text"
          className="backpack-item-name-input colorset-name-input"
          maxLength={80}
          value={name}
          placeholder={fallback}
          aria-label={`Color set ${index + 1} name`}
          onClick={event => event.stopPropagation()}
          onChange={event => spaceUiStore.renameInventoryItem('colorset', index, event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
        />
        {isCurrent && <span className="colorset-active-tag">Active</span>}
        <div className="inv-item-actions">
          <button
            type="button"
            className="backpack-pixel-btn publish"
            title={SPACE_LOCAL_SESSION ? 'Publish in Space Online' : 'Publish to market (AGPL-3.0)'}
            aria-label={SPACE_LOCAL_SESSION ? 'Publish color set online' : 'Publish color set to market'}
            onClick={event => {
              event.stopPropagation();
              onPublish('colorset', item);
            }}
          >
            <PixelPublishIcon />
          </button>
          <button
            type="button"
            className="backpack-pixel-btn"
            title="Copy color set"
            aria-label="Copy color set"
            onClick={event => {
              event.stopPropagation();
              spaceUiStore.copyInventoryItem('colorset', index);
            }}
          >
            <PixelCopyIcon />
          </button>
          <button
            type="button"
            className="backpack-pixel-btn"
            title="Export Protobuf"
            aria-label="Export Protobuf"
            onClick={event => {
              event.stopPropagation();
              spaceUiStore.downloadProtobuf(
                spaceUiStore.inventoryProtobufFilename(item.name, `Color set ${index + 1}`),
                controller?.encodeInventoryItem?.('colorset', item)
              );
            }}
          >
            <PixelExportIcon />
          </button>
          <button
            type="button"
            disabled={isOnlyColorSet}
            className={`backpack-pixel-btn danger ${isOnlyColorSet ? 'disabled' : ''}`}
            title={isOnlyColorSet ? 'Cannot delete the only color set' : 'Delete color set'}
            aria-label={isOnlyColorSet ? 'Cannot delete the only color set' : 'Delete color set'}
            onClick={event => {
              event.stopPropagation();
              if (!isOnlyColorSet) {
                spaceUiStore.deleteInventoryItem('colorset', index);
              }
            }}
          >
            <PixelDeleteIcon />
          </button>
        </div>
      </div>
    </div>
  );
}

function ColorSetSlots({
  items,
  onPublish,
}: {
  items: any[];
  onPublish: (category: InventoryCategory, item: any) => void;
}) {
  const totalCount = items.filter(Boolean).length;

  return (
    <div className="inventory-grid colorset-grid" id="inventory-grid">
      {Array.from({ length: MAX_BACKPACK_SLOTS_PER_CATEGORY }, (_, index) => {
        const item = items[index];
        return item ? (
          <ColorSetCard
            key={item.id || `c:${index}`}
            index={index}
            item={item}
            totalCount={totalCount}
            onPublish={onPublish}
          />
        ) : (
          <EmptyColorSetSlot key={`empty-c:${index}`} />
        );
      })}
    </div>
  );
}

function MarketResourceCard({
  resource,
  onDownload,
  onLike,
  onDelete,
}: {
  resource: SpaceMarketResource;
  onDownload: (resource: SpaceMarketResource) => void;
  onLike: (resource: SpaceMarketResource) => void;
  onDelete: (resource: SpaceMarketResource) => void;
}) {
  const marketClient = spaceUiStore.getMarketClient();
  const [previewItem, setPreviewItem] = useState<any | null>(null);
  const [previewError, setPreviewError] = useState('');

  useEffect(() => {
    const abortController = new AbortController();
    setPreviewItem(null);
    setPreviewError('');
    if (!marketClient) {
      setPreviewError('Market client unavailable');
      return () => abortController.abort();
    }
    void marketClient.loadResourceContent(
      resource.content_url,
      abortController.signal,
      {
        kind: resource.kind,
        name: resource.name,
        digest: resource.digest,
      }
    )
      .then(payload => decodeInventoryResource(payload, resource.kind).portable)
      .then(portable => {
        if (!abortController.signal.aborted) {
          setPreviewItem(inventoryResourcePreviewItem(resource.kind, portable));
        }
      })
      .catch(error => {
        if (!abortController.signal.aborted) {
          setPreviewError(error instanceof Error ? error.message : 'Could not load resource');
        }
      });
    return () => abortController.abort();
  }, [marketClient, resource.content_url, resource.digest, resource.kind, resource.name]);

  const thumbnailRenderer = InventoryThumbnailRenderer.getInstance();
  React.useSyncExternalStore(thumbnailRenderer.subscribe, thumbnailRenderer.getRevision, thumbnailRenderer.getRevision);
  const thumbnail = resource.kind === 'colorset'
    ? null
    : InventoryThumbnailRenderer.getInstance().getThumbnail(previewItem, 96);
  const publisher = resource.publisher.username || resource.publisher.id || 'Former player';

  return (
    <article className="inventory-card market-resource-card">
      <div className={`market-resource-preview ${resource.kind}`}>
        {resource.kind === 'colorset' && previewItem ? (
          <div className="market-colorset-preview">
            {(previewItem?.entries || []).map((entry: any, index: number) => (
              <span key={index} style={{ background: gradientCss(normalizePaletteEntry(entry).stops) }} />
            ))}
          </div>
        ) : thumbnail ? (
          <img className="inv-slot-thumb" src={thumbnail} alt="" draggable={false} />
        ) : (
          <span
            className="market-resource-glyph"
            title={previewError ? `Preview unavailable: ${previewError}` : 'Loading preview'}
          >
            {resource.kind === 'entity' ? 'E' : resource.kind === 'colorset' ? 'C' : 'B'}
          </span>
        )}
      </div>
      <div className="market-resource-body">
        <div className="market-resource-title-row">
          <h3 title={resource.name}>{resource.name}</h3>
        </div>
        <div className="market-resource-meta-row">
          <span className="market-meta-author" title={`Published by ${publisher}`}>
            by {publisher}
          </span>
          <span className="market-meta-dot">·</span>
          <span className="market-meta-spec">
            {resource.kind === 'colorset' ? '9 colors' : `${resource.block_count} voxels`}
          </span>
          <span className="market-meta-dot">·</span>
          <span className="market-meta-downloads" title={`${resource.downloads_count} downloads`}>
            <LiaDownloadSolid size={11} style={{ verticalAlign: -1, marginRight: 2 }} />
            {resource.downloads_count}
          </span>
        </div>
        <div className="market-resource-actions">
          <button
            type="button"
            className="market-card-btn market-card-download-btn primary"
            title={`Download to backpack (${resource.downloads_count} downloads)`}
            onClick={() => onDownload(resource)}
          >
            <LiaDownloadSolid size={13} />
            <span>Download</span>
          </button>
          <button
            type="button"
            className={`market-card-btn market-card-like-btn market-like-btn ${resource.is_liked ? 'active' : ''}`}
            aria-pressed={resource.is_liked}
            title={resource.is_liked ? 'Liked' : 'Like'}
            onClick={() => onLike(resource)}
          >
            {resource.is_liked ? (
              <LiaHeartSolid size={13} style={{ color: '#ff6b81' }} />
            ) : (
              <LiaHeart size={13} />
            )}
            <span>{resource.likes_count}</span>
          </button>
          {resource.can_delete && (
            <button
              type="button"
              className="market-card-btn market-card-delete-btn danger"
              title="Delete market resource"
              aria-label="Delete market resource"
              onClick={() => onDelete(resource)}
            >
              <LiaTrashAltSolid size={13} />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

function MarketSection(props: Parameters<typeof OnlineMarketSection>[0]) {
  if (SPACE_LOCAL_SESSION) return (
    <div className="market-section-container">
      <div className="market-toolbar-top">
        <h3>Market</h3>
        <button type="button" className="market-close-btn" aria-label="Collapse market sidebar"
          onClick={props.onClose}>✕</button>
      </div>
      <OnlineSpaceNotice feature="market" />
    </div>
  );
  return <OnlineMarketSection {...props} />;
}

function OnlineMarketSection({
  category,
  onDownload,
  refreshKey,
  onClose,
  onQuotaChange,
}: {
  category: InventoryCategory;
  onDownload: (resource: SpaceMarketResource) => void;
  refreshKey?: number;
  onClose?: () => void;
  onQuotaChange?: (quota: SpaceMarketQuota) => void;
}) {
  const [marketSort, setMarketSort] = useState<SpaceMarketSort>('latest');
  const [marketMineOnly, setMarketMineOnly] = useState(false);
  const [marketPage, setMarketPage] = useState(1);
  const pageSize = 9;
  const [marketItems, setMarketItems] = useState<SpaceMarketResource[]>([]);
  const [marketTotal, setMarketTotal] = useState(0);
  const [marketQuota, setMarketQuota] = useState<SpaceMarketQuota | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [marketError, setMarketError] = useState('');
  const marketRequestIdRef = useRef(0);
  const marketClient = spaceUiStore.getMarketClient();

  const loadMarket = useCallback(async (
    targetCategory: InventoryCategory,
    sort: SpaceMarketSort,
    page: number,
    mineOnly: boolean
  ) => {
    if (!marketClient) return;
    const requestId = ++marketRequestIdRef.current;
    setMarketLoading(true);
    setMarketError('');
    try {
      const offset = (page - 1) * pageSize;
      const response = await marketClient.listResources(targetCategory, sort, pageSize, offset, mineOnly);
      if (requestId !== marketRequestIdRef.current) return;
      setMarketItems(response.items);
      setMarketTotal(response.total);
      setMarketQuota(response.quota);
      onQuotaChange?.(response.quota);
    } catch (error) {
      if (requestId !== marketRequestIdRef.current) return;
      setMarketError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestId === marketRequestIdRef.current) setMarketLoading(false);
    }
  }, [marketClient, onQuotaChange]);

  // When category, scope, sort, or refreshKey changes, reload market.
  useEffect(() => {
    setMarketPage(1);
    void loadMarket(category, marketSort, 1, marketMineOnly);
  }, [category, marketMineOnly, marketSort, refreshKey, loadMarket]);

  const handlePageChange = (newPage: number) => {
    setMarketPage(newPage);
    void loadMarket(category, marketSort, newPage, marketMineOnly);
  };

  const handleLike = async (resource: SpaceMarketResource) => {
    if (!marketClient) return;
    try {
      const result = await marketClient.toggleLike(resource.id);
      setMarketItems(items => items.map(item => item.id === resource.id
        ? { ...item, is_liked: result.is_liked, likes_count: result.likes_count }
        : item));
    } catch (error: any) {
      spaceUiStore.showToast(error?.message || 'Failed to like resource');
    }
  };

  const handleDelete = async (resource: SpaceMarketResource) => {
    if (!marketClient || !resource.can_delete) return;
    if (!window.confirm(`Delete "${resource.name}" from the market?`)) return;
    try {
      await marketClient.deleteResource(resource.id);
      const nextPage = marketItems.length === 1 && marketPage > 1 ? marketPage - 1 : marketPage;
      setMarketItems(items => items.filter(item => item.id !== resource.id));
      setMarketTotal(total => Math.max(0, total - 1));
      setMarketPage(nextPage);
      void loadMarket(category, marketSort, nextPage, marketMineOnly);
      spaceUiStore.showToast(`Deleted "${resource.name}" from the market.`);
    } catch (error: any) {
      spaceUiStore.showToast(error?.message || 'Failed to delete resource');
    }
  };

  const totalPages = Math.max(1, Math.ceil(marketTotal / pageSize));

  return (
    <div className="market-section-container" id={`market-section-${category}`}>
      <div className="market-toolbar">
        <div className="market-toolbar-top">
          <div className="backpack-section-title">
            <LiaStoreAltSolid size={17} style={{ color: 'var(--accent-light)' }} />
            <span>Market</span>
            {marketTotal > 0 && <span className="market-count-badge">{marketTotal}</span>}
          </div>
          <div className="market-header-actions">
            {marketMineOnly && marketQuota && (
              <span className="market-quota-tag" title="Daily publish quota">
                {marketQuota.published_today}/{marketQuota.daily_limit} today
              </span>
            )}
            {onClose && (
              <button
                type="button"
                className="market-close-btn"
                title="Collapse market sidebar"
                aria-label="Collapse market sidebar"
                onClick={onClose}
              >
                ✕
              </button>
            )}
          </div>
        </div>

        <div className="market-filter-bar">
          <div className="market-pill-group market-scope-buttons" role="group" aria-label="Market collection">
            <button
              type="button"
              className={`market-pill-btn ${!marketMineOnly ? 'active' : ''}`}
              onClick={() => setMarketMineOnly(false)}
            >
              All
            </button>
            <button
              type="button"
              className={`market-pill-btn ${marketMineOnly ? 'active' : ''}`}
              onClick={() => setMarketMineOnly(true)}
            >
              My published
            </button>
          </div>
          <div className="market-pill-group market-sort-buttons" role="group" aria-label="Market ranking">
            {([
              ['latest', 'Newest'],
              ['downloads', 'Popular'],
              ['likes', 'Liked'],
            ] as Array<[SpaceMarketSort, string]>).map(([sort, label]) => (
              <button
                key={sort}
                type="button"
                className={`market-pill-btn ${marketSort === sort ? 'active' : ''}`}
                onClick={() => setMarketSort(sort)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {marketError && <div className="market-state error">{marketError}</div>}

      {marketLoading && marketItems.length === 0 ? (
        <div className="market-state">Loading market resources…</div>
      ) : marketItems.length === 0 ? (
        <div className="market-state empty">
          <LiaStoreAltSolid size={26} />
          <span>
            {marketMineOnly
              ? `You have not published any ${category} resources yet.`
              : `No ${category} resources found. Be the first to publish one!`}
          </span>
        </div>
      ) : (
        <>
          <div className="market-grid">
            {marketItems.map(resource => (
              <MarketResourceCard
                key={resource.id}
                resource={resource}
                onDownload={onDownload}
                onLike={handleLike}
                onDelete={handleDelete}
              />
            ))}
          </div>

          {/* Market Pagination */}
          {totalPages > 1 && (
            <div className="market-pagination">
              <button
                type="button"
                className="market-page-btn"
                disabled={marketPage <= 1}
                title="Previous page"
                onClick={() => handlePageChange(Math.max(1, marketPage - 1))}
              >
                <LiaAngleLeftSolid />
              </button>

              {Array.from({ length: totalPages }, (_, i) => i + 1)
                .filter(p => p === 1 || p === totalPages || Math.abs(p - marketPage) <= 2)
                .map((p, idx, arr) => {
                  const prev = arr[idx - 1];
                  const hasGap = prev && p - prev > 1;
                  return (
                    <React.Fragment key={p}>
                      {hasGap && <span className="market-page-ellipsis">…</span>}
                      <button
                        type="button"
                        className={`market-page-btn ${marketPage === p ? 'active' : ''}`}
                        onClick={() => handlePageChange(p)}
                      >
                        {p}
                      </button>
                    </React.Fragment>
                  );
                })}

              <button
                type="button"
                className="market-page-btn"
                disabled={marketPage >= totalPages}
                title="Next page"
                onClick={() => handlePageChange(Math.min(totalPages, marketPage + 1))}
              >
                <LiaAngleRightSolid />
              </button>
              <span className="market-page-info">
                {marketPage} / {totalPages}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function InventoryModal() {
  const state = useSpaceUiFields(
    'activeInventoryCategory', 'activeModal', 'controller', 'inventoryRevision', 'selectedInventoryIndex', 'activeColorSetId', 'touchMode',
  );
  const activeCategory: 'item' | 'colorset' = state.activeInventoryCategory === 'colorset' ? 'colorset' : 'item';

  const [marketRefreshKey, setMarketRefreshKey] = useState(0);
  const [marketQuota, setMarketQuota] = useState<SpaceMarketQuota | null>(null);
  const [pendingPublish, setPendingPublish] = useState<{ category: InventoryCategory; item: any } | null>(null);
  const [quotaExceededModalOpen, setQuotaExceededModalOpen] = useState(false);
  const [agplDontRemind, setAgplDontRemind] = useState(false);
  const marketClient = spaceUiStore.getMarketClient();

  const AGPL_STORAGE_KEY = 'space_market_agpl_acknowledged';

  // Small screen / touch auto-collapse detection
  const isSmallScreen = useCallback(() => {
    return state.touchMode || (typeof window !== 'undefined' && window.innerWidth < 1100);
  }, [state.touchMode]);

  const [marketOpen, setMarketOpen] = useState<boolean>(() => {
    if (state.touchMode) return false;
    if (typeof window === 'undefined') return true;
    return window.innerWidth >= 1100;
  });

  // Re-check screen size when modal opens
  useEffect(() => {
    if (state.activeModal === 'inventory') {
      if (isSmallScreen()) {
        setMarketOpen(false);
      }
    }
  }, [state.activeModal, isSmallScreen]);

  // Handle ESC key to dismiss prompt dialogs without closing backpack
  useEffect(() => {
    if (!pendingPublish && !quotaExceededModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPendingPublish(null);
        setQuotaExceededModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [pendingPublish, quotaExceededModalOpen]);

  if (state.activeModal !== 'inventory') return null;

  const inventories = state.controller?.inventories;
  const items = inventories?.item?.items || [];
  const colorsets = inventories?.colorset?.items || [];

  const handlePublishRequest = (category: InventoryCategory, item: any) => {
    if (SPACE_LOCAL_SESSION) {
      setPendingPublish({ category, item });
      return;
    }
    if (marketQuota && marketQuota.remaining_today <= 0) {
      setQuotaExceededModalOpen(true);
      return;
    }

    const isAgplAcknowledged = typeof localStorage !== 'undefined' && localStorage.getItem(AGPL_STORAGE_KEY) === 'true';
    if (!isAgplAcknowledged) {
      setPendingPublish({ category, item });
      setAgplDontRemind(false);
      return;
    }

    void doPublish(category, item);
  };

  const confirmAgplPublish = () => {
    const target = pendingPublish;
    if (agplDontRemind && typeof localStorage !== 'undefined') {
      localStorage.setItem(AGPL_STORAGE_KEY, 'true');
    }
    setPendingPublish(null);
    if (target) {
      void doPublish(target.category, target.item);
    }
  };

  const doPublish = async (category: InventoryCategory, item: any) => {
    if (SPACE_LOCAL_SESSION || !marketClient || !state.controller) return;
    const encoded = state.controller.encodeInventoryItem?.(category, item);
    if (!encoded) {
      spaceUiStore.showToast('Could not serialize this backpack item.');
      return;
    }
    const validated = state.controller.parseInventoryImport?.(encoded, category);
    if (!validated?.ok) {
      spaceUiStore.showToast(validated?.error || 'This backpack item is not portable.');
      return;
    }
    const payload = state.controller.encodeInventoryItem?.(category, validated.item);
    if (!payload) {
      spaceUiStore.showToast('Could not canonicalize this backpack item.');
      return;
    }
    try {
      const result = await marketClient.publishResource(category, payload);
      spaceUiStore.showToast(`Published "${result.resource.name}" under AGPL-3.0`);
      setMarketRefreshKey(key => key + 1);
    } catch (error: any) {
      if (error instanceof SpaceMarketError) {
        if (error.code === 'RESOURCE_ALREADY_PUBLISHED') {
          spaceUiStore.showToast('This exact resource is already published.');
          return;
        }
        if (error.code === 'DAILY_PUBLISH_LIMIT_REACHED') {
          setQuotaExceededModalOpen(true);
          return;
        }
      }
      spaceUiStore.showToast(error?.message || 'Publish failed');
    }
  };

  const downloadResource = async (resource: SpaceMarketResource) => {
    if (!marketClient || !state.controller) return;
    try {
      const downloaded = await marketClient.downloadResource(resource.id);
      const category = downloaded.kind === 'colorset' ? 'colorset' : 'item';
      const parsed = state.controller.parseInventoryImport?.(
        downloaded.payload,
        category
      );
      if (!parsed?.ok) throw new Error(parsed?.error || 'Downloaded resource failed local validation.');
      const index = state.controller.addInventoryItem?.(category, parsed.item);
      if (index === null || index === undefined) {
        throw new Error(`${category === 'item' ? 'Item' : 'Color set'} backpack is full.`);
      }
      state.controller.setActiveInventoryCategory?.(category);
      spaceUiStore.syncInventoryState();
      spaceUiStore.showToast(`Downloaded to ${category === 'item' ? 'item' : 'color set'} slot ${index + 1} · AGPL-3.0`);
    } catch (error: any) {
      spaceUiStore.showToast(error?.message || 'Download failed');
    }
  };

  return (
    <div
      id="inventory-modal"
      className="custom-modal open"
      onPointerDown={event => {
        if (event.target === event.currentTarget) spaceUiStore.toggleInventoryModal(false);
      }}
      onMouseDown={event => {
        if (event.target === event.currentTarget) spaceUiStore.toggleInventoryModal(false);
      }}
    >
      <div className="modal-content inventory-modal-content">
        <div className="modal-header">
          <div className="inventory-header-title-group">
            <div className="inventory-title-row">
              <h2>Backpack &amp; Market</h2>
            </div>
            <div className="backpack-tabs-bar" role="tablist" aria-label="Resource categories">
              <button
                type="button"
                id="backpack-tab-items"
                role="tab"
                aria-selected={activeCategory !== 'colorset'}
                className={`backpack-tab-btn ${activeCategory !== 'colorset' ? 'active' : ''}`}
                onClick={() => spaceUiStore.selectInventoryCategory('item')}
              >
                Items
              </button>
              <button
                type="button"
                id="backpack-tab-colorset"
                role="tab"
                aria-selected={activeCategory === 'colorset'}
                className={`backpack-tab-btn ${activeCategory === 'colorset' ? 'active' : ''}`}
                onClick={() => spaceUiStore.selectInventoryCategory('colorset')}
              >
                Color Set
              </button>
            </div>
          </div>
          <div className="inventory-header-actions">
            <button
              type="button"
              id="toggle-market-sidebar-btn"
              className={`backpack-market-toggle-btn ${marketOpen ? 'active' : ''}`}
              title={marketOpen ? 'Collapse market sidebar' : 'Expand market sidebar'}
              aria-expanded={marketOpen}
              onClick={() => setMarketOpen(open => !open)}
            >
              <LiaStoreAltSolid size={15} />
              <span>Market</span>
              {marketOpen ? <LiaAngleRightSolid size={12} /> : <LiaAngleLeftSolid size={12} />}
            </button>
            <button
              type="button"
              id="close-inv-btn"
              className="icon-btn inventory-close-btn"
              aria-label="Close backpack"
              title="Close backpack (ESC)"
              onClick={() => spaceUiStore.toggleInventoryModal(false)}
            >
              ✕
            </button>
          </div>
        </div>

        {activeCategory !== 'colorset' && (
          <div className={`backpack-tab-panel backpack-split-layout ${marketOpen ? 'market-open' : 'market-collapsed'}`} id="backpack-panel-items">
            <div className="backpack-main-col">
              <div className="backpack-section-header">
                <div className="backpack-section-title">
                  <LiaBoxesSolid size={18} />
                  <span>My Items</span>
                </div>
                <div className="backpack-panel-footer">
                  <div className="backpack-panel-actions">
                    <Import3DModelPopover />
                    <ImportProtobufButton category="items" />
                  </div>
                </div>
              </div>

              <InventorySlotsRow
                items={items}
                onPublish={handlePublishRequest}
              />
            </div>

            {marketOpen && (
              <aside className="backpack-market-sidebar">
                <MarketSection
                  key={activeCategory}
                  category={activeCategory}
                  onDownload={downloadResource}
                  refreshKey={marketRefreshKey}
                  onClose={() => setMarketOpen(false)}
                  onQuotaChange={setMarketQuota}
                />
              </aside>
            )}
          </div>
        )}

        {activeCategory === 'colorset' && (
          <div className={`backpack-tab-panel backpack-split-layout ${marketOpen ? 'market-open' : 'market-collapsed'}`} id="backpack-panel-colorset">
            <div className="backpack-main-col">
              <div className="backpack-section-header">
                <div className="backpack-section-title">
                  <LiaBoxesSolid size={18} />
                  <span>My Color Sets</span>
                </div>
                <div className="backpack-panel-footer">
                  <div className="backpack-panel-actions">
                    <ImportProtobufButton category="colorset" />
                  </div>
                </div>
              </div>

              <ColorSetSlots items={colorsets} onPublish={handlePublishRequest} />
            </div>

            {marketOpen && (
              <aside className="backpack-market-sidebar">
                <MarketSection
                  category="colorset"
                  onDownload={downloadResource}
                  refreshKey={marketRefreshKey}
                  onClose={() => setMarketOpen(false)}
                  onQuotaChange={setMarketQuota}
                />
              </aside>
            )}
          </div>
        )}
      </div>

      {pendingPublish && SPACE_LOCAL_SESSION && (
        <div className="market-prompt-modal-backdrop" onClick={event => {
          if (event.target === event.currentTarget) setPendingPublish(null);
        }}>
          <div className="market-prompt-dialog" role="dialog" aria-modal="true" aria-label="Publish to Market Online">
            <OnlineSpaceNotice feature="publish" />
            <div className="market-prompt-actions">
              <button type="button" className="backpack-section-btn" onClick={() => spaceUiStore.downloadProtobuf(
                spaceUiStore.inventoryProtobufFilename(pendingPublish.item?.name, 'Offline item'),
                state.controller?.encodeInventoryItem?.(pendingPublish.category, pendingPublish.item),
              )}>Export Protobuf</button>
              <button type="button" className="backpack-section-btn primary" onClick={() => setPendingPublish(null)}>Back to Backpack</button>
            </div>
          </div>
        </div>
      )}

      {pendingPublish && !SPACE_LOCAL_SESSION && (
        <div
          className="market-prompt-modal-backdrop"
          id="market-agpl-confirm-modal"
          onClick={e => {
            if (e.target === e.currentTarget) setPendingPublish(null);
          }}
        >
          <div className="market-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="market-agpl-title">
            <div className="market-prompt-header">
              <LiaStoreAltSolid size={20} style={{ color: 'var(--accent-light)' }} />
              <h3 id="market-agpl-title">Publish to Community Market</h3>
            </div>
            <div className="market-prompt-body">
              <p>
                Publishing <strong>"{pendingPublish.item?.name || 'Untitled'}"</strong> will make it publicly accessible to all players under the <strong>AGPL-3.0-only</strong> license.
              </p>
              <p className="market-prompt-subtext">
                Anyone will be free to download, inspect, use, and build with your creation.
              </p>
              <label className="market-agpl-checkbox-row">
                <input
                  type="checkbox"
                  id="market-agpl-dont-remind-checkbox"
                  checked={agplDontRemind}
                  onChange={e => setAgplDontRemind(e.target.checked)}
                />
                <span>Do not remind me again</span>
              </label>
            </div>
            <div className="market-prompt-actions">
              <button
                type="button"
                className="backpack-section-btn"
                onClick={() => setPendingPublish(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="backpack-section-btn primary"
                onClick={confirmAgplPublish}
              >
                Publish under AGPL-3.0
              </button>
            </div>
          </div>
        </div>
      )}

      {quotaExceededModalOpen && (
        <div
          className="market-prompt-modal-backdrop"
          id="market-quota-exceeded-modal"
          onClick={e => {
            if (e.target === e.currentTarget) setQuotaExceededModalOpen(false);
          }}
        >
          <div className="market-prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="market-quota-title">
            <div className="market-prompt-header">
              <LiaStoreAltSolid size={20} style={{ color: '#ffb300' }} />
              <h3 id="market-quota-title">Daily Publish Limit Reached</h3>
            </div>
            <div className="market-prompt-body">
              <p>
                You have reached your daily community market publication limit ({marketQuota ? `${marketQuota.published_today}/${marketQuota.daily_limit}` : '10/10'}).
              </p>
              <p className="market-prompt-subtext">
                Publish quota resets every day at midnight (UTC). You can still browse, download, and use all community resources.
              </p>
            </div>
            <div className="market-prompt-actions">
              <button
                type="button"
                className="backpack-section-btn primary"
                onClick={() => setQuotaExceededModalOpen(false)}
              >
                Understood
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

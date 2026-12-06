import React, { useState } from 'react';
import {
  VOXEL_METAL_COLOR_PRESETS,
  VoxelMaterialIds,
  emissiveVoxelMaterialId,
  isEmissiveVoxelMaterial,
  isMetalVoxelMaterial,
  isTranslucentVoxelMaterial,
  metalVoxelMaterialId,
  voxelMaterialEmission,
  voxelMaterialMetalPolish,
  voxelMaterialTransparency,
} from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';

type MaterialSelectorProps = {
  materialId: number;
  onChange: (materialId: number) => void;
  onSelectPresetColor?: (hex: string) => void;
};

const METAL_FINISH_PRESETS = [
  { label: 'Cast', polish: 0 },
  { label: 'Brushed', polish: 40 },
  { label: 'Polished', polish: 70 },
  { label: 'Chrome', polish: 100 },
] as const;

export function MaterialSelector({ materialId, onChange, onSelectPresetColor }: MaterialSelectorProps) {
  // Zero transparency or zero glow uses the default ID, without hiding the active slider.
  const [editingZeroMode, setEditingZeroMode] = useState<'none' | 'transparent' | 'emissive'>('none');
  const transparent = isTranslucentVoxelMaterial(materialId)
    || (materialId === VoxelMaterialIds.DEFAULT && editingZeroMode === 'transparent');
  const emissive = isEmissiveVoxelMaterial(materialId)
    || (materialId === VoxelMaterialIds.DEFAULT && editingZeroMode === 'emissive');
  const metal = isMetalVoxelMaterial(materialId);
  const transparency = voxelMaterialTransparency(materialId);
  const emission = voxelMaterialEmission(materialId);
  const polish = voxelMaterialMetalPolish(materialId);

  const changeTransparency = (value: number) => {
    if (!Number.isFinite(value)) return;
    const percentage = Math.round(Math.max(0, Math.min(100, value)));
    setEditingZeroMode(percentage === 0 ? 'transparent' : 'none');
    onChange(percentage === 0 ? VoxelMaterialIds.DEFAULT : percentage + 1);
  };

  const changeEmission = (value: number) => {
    if (!Number.isFinite(value)) return;
    const percentage = Math.round(Math.max(0, Math.min(100, value)));
    setEditingZeroMode(percentage === 0 ? 'emissive' : 'none');
    onChange(emissiveVoxelMaterialId(percentage));
  };

  const changePolish = (value: number) => {
    if (!Number.isFinite(value)) return;
    setEditingZeroMode('none');
    onChange(metalVoxelMaterialId(value));
  };

  const chooseDefault = () => {
    setEditingZeroMode('none');
    onChange(VoxelMaterialIds.DEFAULT);
  };

  return (
    <div className="material-selector">
      <span className="material-selector-label">Material</span>
      <div className="material-selector-types" role="group" aria-label="Material type">
        <button type="button" aria-pressed={!transparent && !emissive && !metal && materialId === VoxelMaterialIds.DEFAULT}
          onClick={chooseDefault}>Default</button>
        <button type="button" aria-pressed={metal} onClick={() => {
          if (!metal) {
            setEditingZeroMode('none');
            onChange(VoxelMaterialIds.METAL);
          }
        }}>Metal</button>
        <button type="button" aria-pressed={emissive} onClick={() => {
          if (!emissive) {
            setEditingZeroMode('none');
            onChange(VoxelMaterialIds.EMISSIVE);
          }
        }}>Emissive</button>
        <button type="button" aria-pressed={transparent} onClick={() => {
          if (!transparent) {
            setEditingZeroMode('none');
            onChange(VoxelMaterialIds.TRANSLUCENT);
          }
        }}>Transparent</button>
      </div>
      {metal && <div className="material-transparency">
        <label className="material-transparency-value">
          <span>Polish</span>
          <span className="material-transparency-number">
            <input type="number" min={0} max={100} step={10} value={polish}
              aria-label="Metal polish percentage"
              onChange={event => changePolish(event.currentTarget.valueAsNumber)} />
            <span aria-hidden="true">%</span>
          </span>
        </label>
        <input className="material-transparency-slider" type="range" min={0} max={100} step={10}
          aria-label="Polish" aria-valuetext={`${polish}%`}
          value={polish} onChange={event => changePolish(event.currentTarget.valueAsNumber)} />
        <div className="material-metal-presets" role="group" aria-label="Metal finish presets">
          {METAL_FINISH_PRESETS.map(preset => (
            <button key={preset.label} type="button" aria-pressed={polish === preset.polish}
              onClick={() => changePolish(preset.polish)}>{preset.label}</button>
          ))}
        </div>
        {onSelectPresetColor && <div className="material-metal-swatches" role="group" aria-label="Metal color presets">
          {VOXEL_METAL_COLOR_PRESETS.map(preset => (
            <button key={preset.name} type="button" className="material-metal-swatch"
              style={{ backgroundColor: preset.hex }}
              title={`${preset.name} (${preset.hex.toUpperCase()})`}
              aria-label={`Apply ${preset.name} metal color`}
              onClick={() => onSelectPresetColor(preset.hex)} />
          ))}
        </div>}
      </div>}
      {emissive && <div className="material-transparency">
        <label className="material-transparency-value">
          <span>Glow</span>
          <span className="material-transparency-number">
            <input type="number" min={0} max={100} step={1} value={emission}
              aria-label="Glow percentage"
              onChange={event => changeEmission(event.currentTarget.valueAsNumber)} />
            <span aria-hidden="true">%</span>
          </span>
        </label>
        <input className="material-transparency-slider" type="range" min={0} max={100} step={1}
          aria-label="Glow" aria-valuetext={`${emission}%`}
          value={emission} onChange={event => changeEmission(event.currentTarget.valueAsNumber)} />
        <div className="material-transparency-scale" aria-hidden="true">
          {[0, 25, 50, 75, 100].map(value => <span key={value}>{value}</span>)}
        </div>
      </div>}
      {transparent && <div className="material-transparency">
        <label className="material-transparency-value">
          <span>Transparency</span>
          <span className="material-transparency-number">
            <input type="number" min={0} max={100} step={1} value={transparency}
              aria-label="Transparency percentage"
              onChange={event => changeTransparency(event.currentTarget.valueAsNumber)} />
            <span aria-hidden="true">%</span>
          </span>
        </label>
        <input className="material-transparency-slider" type="range" min={0} max={100} step={1}
          aria-label="Transparency" aria-valuetext={`${transparency}%`}
          value={transparency} onChange={event => changeTransparency(event.currentTarget.valueAsNumber)} />
        <div className="material-transparency-scale" aria-hidden="true">
          {[0, 25, 50, 75, 100].map(value => <span key={value}>{value}</span>)}
        </div>
      </div>}
    </div>
  );
}

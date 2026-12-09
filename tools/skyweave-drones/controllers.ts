/**
 * Six specialist straight-line AssemblyScript drone controllers decomposed from
 * Skyweave Interchange. All controllers use zero nested functions/closures and
 * emit into the shared `qS` / `qM` overwrite-without-air queues in `kernel-as.ts`.
 */

import {
  assembleSkyweaveDroneScript,
  inlineDistToAvenue,
  inlineDistToExpressway,
  inlineDistrict,
  inlineEvalUrbanLot,
  inlineHash,
  inlinePNoise,
  inlineTerrainHeight,
} from './kernel-as.ts';
import { SKYWEAVE_DRONE_SPECS, type SkyweaveDroneRoleId } from './models.ts';

const pushS = (x: string, y: string, z: string, col: string, mat = 'MAT_NORMAL') =>
  `qS.push(${x}); qS.push(${y}); qS.push(${z}); qS.push(${col}); qS.push(${mat});`;

const pushM = (gx: string, gy: string, gz: string, col: string, mat = 'MAT_NORMAL') =>
  `qM.push(${gx}); qM.push(${gy}); qM.push(${gz}); qM.push(${col}); qM.push(${mat});`;

const pushMF = (wx: string, wy: string, wz: string, col: string, mat = 'MAT_NORMAL') =>
  `qM.push(<i32>Math.round((${wx}) * 8.0)); qM.push(<i32>Math.round((${wy}) * 8.0)); qM.push(<i32>Math.round((${wz}) * 8.0)); qM.push(${col}); qM.push(${mat});`;

function buildTerrainScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[0];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 256,
      maxQsItems: 176,
      maxQmItems: 0,
      maxScanChunksPerTick: 4,
    },
    {
      constants: `
const C_GRASS_A: i32 = 0x3b7029;
const C_GRASS_B: i32 = 0x4a8233;
const C_GRASS_DEEP: i32 = 0x2a5720;
const C_MEADOW: i32 = 0x5a8c38;
const C_SOIL: i32 = 0x5a4f3e;
const C_SAND: i32 = 0xc4b48a;
const C_RIVERBED: i32 = 0x6a6450;
const C_CLIFF_L: i32 = 0xc9cdc8;
const C_CLIFF_M: i32 = 0xa9b0ad;
const C_CLIFF_D: i32 = 0x7c8784;
const C_WATER: i32 = 0x2f8fb0;
const C_WATER_SHALLOW: i32 = 0x4bb0c4;
const MAT_WATER: i32 = 47;
const MAT_WATER_SHALLOW: i32 = 59;`,
      chunkHasWorkBlock: `chunkWorkFlag = true;`,
      desiredAltitudeBlock: `
let _altH: f64 = 12.0;
${inlineTerrainHeight('nx', 'nz', '_altH')}
desiredY = Math.max(_altH, <f64>WATER) + CRUISE_CLEARANCE;`,
      stepChunkWorkBlock: `
let yCur: i32 = <i32>state.getNumber("subY", -1);
let colsDone: i32 = 0;
while (sub < 256 && colsDone < 16 && (qS.length / 5) < MAX_QS_ITEMS) {
  const lx: i32 = sub & 15;
  const lz: i32 = sub >> 4;
  const wx: i32 = activeCx * 16 + lx;
  const wz: i32 = activeCz * 16 + lz;
  const fx: f64 = <f64>wx + 0.5;
  const fz: f64 = <f64>wz + 0.5;

  // Evaluate center + 2-axis slope stencil in one compact loop
  let hfC: f64 = 12.0, hfX: f64 = 12.0, hfZ: f64 = 12.0;
  for (let st: i32 = 0; st < 3; st++) {
    const sx: f64 = st == 1 ? fx + 1.0 : fx;
    const sz: f64 = st == 2 ? fz + 1.0 : fz;
    let sh: f64 = 12.0;
    ${inlineTerrainHeight('sx', 'sz', 'sh')}
    if (st == 0) hfC = sh;
    else if (st == 1) hfX = sh;
    else hfZ = sh;
  }
  const h: i32 = max<i32>(2, <i32>Math.round(hfC));
  const gx: f64 = hfX - hfC;
  const gz: f64 = hfZ - hfC;
  const slope: f64 = Math.sqrt(gx * gx + gz * gz);

  let cliffN: f64 = 0.0, lushN: f64 = 0.0, bandN: f64 = 0.0, gh: f64 = 0.0;
  ${inlinePNoise('fx', 'fz', '32.0', '41', 'cliffN')}
  ${inlinePNoise('fx', 'fz', '32.0', '45', 'lushN')}
  ${inlinePNoise('fx', 'fz', '16.0', '43', 'bandN')}
  ${inlineHash('((wx % WORLD_W) + WORLD_W) % WORLD_W', '((wz % WORLD_L) + WORLD_L) % WORLD_L', '44', 'gh')}

  const isCliff: bool = slope > 0.85 || (h > 24 && slope > 0.48 && cliffN > 0.42);
  const bandOff: i32 = <i32>Math.floor(bandN * 4.0);
  const topY: i32 = h < WATER ? WATER : h;
  if (yCur < 0 || yCur > topY) yCur = topY;

  let colComplete: bool = true;
  while (yCur >= 0) {
    if ((qS.length / 5) >= MAX_QS_ITEMS) {
      colComplete = false;
      break;
    }
    let col: i32 = C_CLIFF_M;
    let mat: i32 = MAT_NORMAL;
    if (yCur > h) {
      col = WATER - h <= 1 ? C_WATER_SHALLOW : C_WATER;
      mat = WATER - h <= 1 ? MAT_WATER_SHALLOW : MAT_WATER;
    } else if (h < WATER) {
      col = yCur >= h - 1 ? C_RIVERBED : (yCur % 3 == 0 ? C_CLIFF_D : C_CLIFF_M);
    } else if (h <= WATER + 1 && yCur >= h - 1) {
      col = C_SAND;
    } else if (isCliff && yCur >= h - 9) {
      const band: i32 = (yCur + bandOff) % 5;
      col = band == 0 ? C_CLIFF_D : band <= 2 ? C_CLIFF_M : C_CLIFF_L;
    } else if (yCur == h) {
      col = lushN > 0.62 ? C_MEADOW : gh < 0.34 ? C_GRASS_DEEP : gh < 0.72 ? C_GRASS_A : C_GRASS_B;
    } else if (yCur >= h - 2) {
      col = C_SOIL;
    } else {
      col = yCur % 4 == 0 ? C_CLIFF_D : C_CLIFF_M;
    }
    ${pushS('wx', 'yCur', 'wz', 'col', 'mat')}
    yCur--;
  }
  if (!colComplete) break;
  yCur = -1;
  sub++;
  colsDone++;
}
state.setNumber("subY", <f64>yCur);`,
    },
  );
}

function buildRoadScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[1];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 256,
      maxQsItems: 40,
      maxQmItems: 180,
      maxScanChunksPerTick: 24,
    },
    {
      constants: `
const C_ASPHALT: i32 = 0x43474d;
const C_SIDEWALK: i32 = 0xbab4a8;
const C_PAVING: i32 = 0xccc6b8;
const C_CONCRETE: i32 = 0xc6cacb;
const C_RETAIN: i32 = 0xaeb4b5;
const C_EMBANK: i32 = 0x8a8676;
const C_GIRDER: i32 = 0xb3b9bc;
const C_PIER: i32 = 0xc3c8ca;
const C_PAINT_W: i32 = 0xeef0ea;
const C_PAINT_Y: i32 = 0xe8c547;
const C_CROSSWALK: i32 = 0xe9ede8;
const C_TITANIUM: i32 = 0xb6c2ce;
const C_POLE: i32 = 0x6f7b86;
const C_LAMP: i32 = 0xfff2d8;
const C_RAIL_GLASS: i32 = 0xb8e0f8;
const C_SIG_GREEN: i32 = 0x48e882;
const C_SIG_RED: i32 = 0xff4c54;
const MAT_RAIL_GLASS: i32 = 68;`,
      chunkHasWorkBlock: `
let _dArtChk: f64 = 999.0;
${inlineDistToAvenue('<f64>(activeCx * 16) + 8.0', '<f64>(activeCz * 16) + 8.0', '_dArtChk')}
chunkWorkFlag = _dArtChk < ART_HW + 16.0;`,
      desiredAltitudeBlock: `
let _altH: f64 = 12.0;
${inlineTerrainHeight('nx', 'nz', '_altH')}
desiredY = Math.max(_altH + 1.0, <f64>(WATER + 3)) + CRUISE_CLEARANCE;`,
      stepChunkWorkBlock: `
let mCur: i32 = <i32>state.getNumber("subM", 0);
let colsDone: i32 = 0;
while (sub < 256 && colsDone < 14 && (qS.length / 5) < MAX_QS_ITEMS && (qM.length / 5) < MAX_QM_ITEMS && ((qS.length + qM.length) / 5) < 180) {
  const lx: i32 = sub & 15;
  const lz: i32 = sub >> 4;
  const wx: i32 = activeCx * 16 + lx;
  const wz: i32 = activeCz * 16 + lz;
  const fx: f64 = <f64>wx + 0.5;
  const fz: f64 = <f64>wz + 0.5;

  const a: i32 = <i32>Math.round((fx - 64.0) / ART_CELL);
  const b: i32 = <i32>Math.round((fz - 64.0) / ART_CELL);
  const nsX: f64 = <f64>a * ART_CELL + 64.0 + Math.sin((fz - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((a & 1) == 0 ? 1.0 : -1.0);
  const ewZ: f64 = <f64>b * ART_CELL + 64.0 + Math.sin((fx - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((b & 1) == 0 ? 1.0 : -1.0);
  const wNS: f64 = fx - nsX;
  const wEW: f64 = fz - ewZ;
  const aNS: f64 = Math.abs(wNS);
  const aEW: f64 = Math.abs(wEW);
  const minW: f64 = aNS < aEW ? aNS : aEW;
  if (minW > ART_HW + 0.5) {
    sub++;
    mCur = 0;
    continue;
  }

  const inIntersect: bool = aNS <= ART_HW + 2.0 && aEW <= ART_HW + 2.0;
  const alongNS: bool = aNS <= aEW;
  const wSigned: f64 = alongNS ? wNS : wEW;
  const aw: f64 = minW;
  const sCoord: f64 = alongNS ? fz : fx;
  const distInter: f64 = alongNS ? aEW : aNS;

  let g0: f64 = 12.0, sm0: f64 = 12.0;
  ${inlineTerrainHeight('fx', 'fz', 'g0', 'sm0')}
  const hf: f64 = Math.max(Math.max(sm0 + 1.5, g0 + 0.8), <f64>(WATER + 3));
  const h8: i32 = <i32>Math.round(hf * 8.0);
  const yBase: i32 = h8 >> 3;
  const sub8: i32 = h8 & 7;
  const th: i32 = max<i32>(2, <i32>Math.round(g0));
  const onSidewalk: bool = !inIntersect && aw > ART_ROAD;
  const isBridge: bool = th < WATER || yBase > th + 3;

  // Solid 1 m slab + bridge piers / retaining wall (always strictly > th)
  if (mCur == 0) {
    ${pushS('wx', 'yBase', 'wz', 'onSidewalk ? C_SIDEWALK : C_ASPHALT')}
    if (yBase - 1 > th) {
      if (isBridge) {
        ${pushS('wx', 'yBase - 1', 'wz', 'C_GIRDER')}
        const sMod: i32 = ((<i32>Math.round(sCoord) % 16) + 16) % 16;
        if (sMod <= 1 && Math.abs(aw - 5.5) < 1.0) {
          for (let py: i32 = yBase - 2; py > th; py--) {
            ${pushS('wx', 'py', 'wz', 'C_PIER')}
          }
        }
      } else {
        const fillCol: i32 = aw > ART_HW - 1.2 ? C_RETAIN : C_EMBANK;
        for (let py: i32 = yBase - 1; py > th; py--) {
          ${pushS('wx', 'py', 'wz', 'fillCol')}
        }
      }
    }
    mCur = 1;
  }

  // 0.125 m micro-voxel slope ramp cap, kerbs, crosswalks, dashed/double-yellow lane stripes
  const gx0: i32 = wx * 8;
  const gz0: i32 = wz * 8;
  const gyTop: i32 = yBase * 8 + 8 + sub8;
  let pausedM: bool = false;

  if (mCur >= 1 && mCur < 65) {
    const needSlope: bool = sub8 > 0;
    const needCross: bool = !inIntersect && distInter >= 10.5 && distInter <= 14.5 && aw <= ART_ROAD - 0.5;
    const needStop: bool = !inIntersect && distInter >= 15.0 && distInter <= 16.0 && aw <= ART_ROAD - 0.4;
    const needCenter: bool = !inIntersect && distInter > 16.0 && aw < 0.7;
    const needDash: bool = !inIntersect && distInter > 16.0 && Math.abs(aw - 3.5) < 0.6;
    const needKerb: bool = !inIntersect && Math.abs(aw - ART_ROAD) < 0.65;

    if (needSlope || needCross || needStop || needCenter || needDash || needKerb) {
      let idx: i32 = mCur - 1;
      while (idx < 64) {
        if ((qM.length / 5) >= MAX_QM_ITEMS - 2) { pausedM = true; break; }
        const mx: i32 = idx & 7;
        const mz: i32 = idx >> 3;
        const mfx: f64 = <f64>wx + (<f64>mx + 0.5) * 0.125;
        const mfz: f64 = <f64>wz + (<f64>mz + 0.5) * 0.125;
        const mNSx: f64 = <f64>a * ART_CELL + 64.0 + Math.sin((mfz - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((a & 1) == 0 ? 1.0 : -1.0);
        const mEWz: f64 = <f64>b * ART_CELL + 64.0 + Math.sin((mfx - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((b & 1) == 0 ? 1.0 : -1.0);
        const mw: f64 = alongNS ? (mfx - mNSx) : (mfz - mEWz);
        const maw: f64 = Math.abs(mw);
        const ms: f64 = alongNS ? mfz : mfx;
        const mdInt: f64 = alongNS ? Math.abs(mfz - mEWz) : Math.abs(mfx - mNSx);
        const surfCol: i32 = onSidewalk ? C_SIDEWALK : C_ASPHALT;

        if (needKerb && maw >= ART_ROAD && maw <= ART_ROAD + 0.28) {
          ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'C_CONCRETE')}
          ${pushM('gx0 + mx', 'gyTop + 1', 'gz0 + mz', 'C_PAVING')}
        } else if (needCross && mdInt >= 10.6 && mdInt <= 14.2 && maw <= ART_ROAD - 0.5) {
          let stp: f64 = (mw + 0.25) - Math.floor(mw + 0.25);
          if (stp < 0.5) { ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'C_CROSSWALK')} }
          else if (needSlope) { ${pushM('gx0 + mx', 'gyTop - 1', 'gz0 + mz', 'surfCol')} }
        } else if (needStop && mdInt >= 15.2 && mdInt <= 15.65 && maw >= 0.5 && maw <= ART_ROAD - 0.5) {
          ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'C_PAINT_W')}
        } else if (needCenter && mdInt > 16.0 && Math.abs(maw - 0.24) < 0.10) {
          ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'C_PAINT_Y')}
        } else if (needDash && mdInt > 16.0 && Math.abs(maw - 3.5) < 0.10 && ((<i32>Math.floor(ms / 6.0)) & 1) == 0) {
          ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'C_PAINT_W')}
        } else if (needSlope) {
          ${pushM('gx0 + mx', 'gyTop - 1', 'gz0 + mz', 'surfCol')}
        }
        idx++;
      }
      mCur = idx + 1;
    } else {
      mCur = 65;
    }
  }
  if (pausedM) break;

  // Bridge glass railings, sidewalk streetlights & 4-corner traffic signals
  if ((qM.length / 5) < MAX_QM_ITEMS - 16) {
    if (isBridge && !inIntersect && aw >= ART_HW - 0.85 && aw <= ART_HW + 0.2) {
      const isPost: bool = (((<i32>Math.round(sCoord) % 4) + 4) % 4) == 0;
      const rCol: i32 = isPost ? C_TITANIUM : C_RAIL_GLASS;
      const rMat: i32 = isPost ? MAT_NORMAL : MAT_RAIL_GLASS;
      for (let ly: i32 = 0; ly < 6; ly++) { ${pushM('gx0 + 3', 'gyTop + ly', 'gz0 + 3', 'rCol', 'rMat')} }
      ${pushM('gx0 + 3', 'gyTop + 6', 'gz0 + 3', 'C_TITANIUM')}
    }
    const lampMod: i32 = ((<i32>Math.round(sCoord) % 24) + 24) % 24;
    if (!inIntersect && distInter > 18.0 && Math.abs(aw - 8.2) < 0.55 && lampMod == 0) {
      const armDir: i32 = wSigned > 0.0 ? -1 : 1;
      for (let ly: i32 = 0; ly < 32; ly += 2) {
        ${pushM('gx0 + 3', 'gyTop + ly', 'gz0 + 3', 'C_POLE')}
        ${pushM('gx0 + 3', 'gyTop + ly + 1', 'gz0 + 3', 'C_POLE')}
      }
      for (let arm: i32 = 1; arm <= 9; arm++) {
        const ax: i32 = alongNS ? gx0 + 3 + armDir * arm : gx0 + 3;
        const az: i32 = alongNS ? gz0 + 3 : gz0 + 3 + armDir * arm;
        ${pushM('ax', 'gyTop + 32', 'az', 'C_POLE')}
        if (arm >= 7) { ${pushM('ax', 'gyTop + 31', 'az', 'C_LAMP', 'MAT_EMISSIVE')} }
      }
    }
    if (Math.abs(aNS - 8.5) < 0.6 && Math.abs(aEW - 8.5) < 0.6) {
      for (let ly: i32 = 0; ly < 28; ly += 2) {
        ${pushM('gx0 + 4', 'gyTop + ly', 'gz0 + 4', 'C_POLE')}
        ${pushM('gx0 + 4', 'gyTop + ly + 1', 'gz0 + 4', 'C_POLE')}
      }
      ${pushM('gx0 + 4', 'gyTop + 26', 'gz0 + 4', 'C_SIG_GREEN', 'MAT_EMISSIVE')}
      ${pushM('gx0 + 4', 'gyTop + 28', 'gz0 + 4', 'C_SIG_RED', 'MAT_EMISSIVE')}
    }
  } else {
    break;
  }

  mCur = 0;
  sub++;
  colsDone++;
}
state.setNumber("subM", <f64>mCur);`,
    },
  );
}

function buildViaductScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[2];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 256,
      maxQsItems: 56,
      maxQmItems: 148,
      maxScanChunksPerTick: 48,
    },
    {
      constants: `
const C_EXP_ASPHALT: i32 = 0x3a3f46;
const C_CONCRETE: i32 = 0xc6cacb;
const C_CONC_SHADE: i32 = 0x9ea6ab;
const C_GIRDER: i32 = 0xb3b9bc;
const C_GIRDER_SHADE: i32 = 0x8f979c;
const C_PARAPET: i32 = 0xdde2e4;
const C_PIER: i32 = 0xc3c8ca;
const C_TITANIUM: i32 = 0xb6c2ce;
const C_PAINT_W: i32 = 0xeef0ea;
const C_PAINT_Y: i32 = 0xe8c547;
const C_REFLECTOR: i32 = 0xffd57a;
const C_NOISE_GLASS: i32 = 0xc6e7f6;
const C_SIGN_GREEN: i32 = 0x1d6a48;
const C_SIGN_WHITE: i32 = 0xf0f4f8;
const C_LAMP: i32 = 0xfff2d8;
const C_POLE: i32 = 0x6f7b86;
const MAT_NOISE_GLASS: i32 = 74;`,
      chunkHasWorkBlock: `
let _dExpChk: f64 = 999.0;
${inlineDistToExpressway('<f64>(activeCx * 16) + 8.0', '<f64>(activeCz * 16) + 8.0', '_dExpChk')}
chunkWorkFlag = _dExpChk < EXP_HW + 18.0;`,
      desiredAltitudeBlock: `
let _altH: f64 = 12.0, _altSm: f64 = 12.0;
${inlineTerrainHeight('nx', 'nz', '_altH', '_altSm', false)}
desiredY = Math.max(_altSm + 12.0, <f64>(WATER + 12)) + <f64>LEVEL_GAP + CRUISE_CLEARANCE;`,
      stepChunkWorkBlock: `
let colsDone: i32 = 0;
while (sub < 256 && colsDone < 8 && (qS.length / 5) < MAX_QS_ITEMS - 6 && (qM.length / 5) < MAX_QM_ITEMS - 10 && ((qS.length + qM.length) / 5) < 164) {
  const lx: i32 = sub & 15;
  const lz: i32 = sub >> 4;
  const wx: i32 = activeCx * 16 + lx;
  const wz: i32 = activeCz * 16 + lz;
  const fx: f64 = <f64>wx + 0.5;
  const fz: f64 = <f64>wz + 0.5;

  const ei: i32 = <i32>Math.round(fx / EXP_CELL);
  const ej: i32 = <i32>Math.round(fz / EXP_CELL);
  const segJ: i32 = <i32>Math.floor(fz / EXP_CELL);
  const nxC: i32 = max<i32>(1, WORLD_W / 512);
  const nzC: i32 = max<i32>(1, WORLD_L / 512);
  const wi: i32 = ((ei % nxC) + nxC) % nxC;
  let hSeg: f64 = 0.0, hN: f64 = 0.0, hS: f64 = 0.0;
  ${inlineHash('wi', '((segJ % nzC) + nzC) % nzC', '103', 'hSeg')}
  ${inlineHash('wi', '(((ej - 1) % nzC) + nzC) % nzC', '103', 'hN')}
  ${inlineHash('wi', '((ej % nzC) + nzC) % nzC', '103', 'hS')}
  const hasSeg: bool = wi == 0 || hSeg < 0.72;
  const hasN: bool = wi == 0 || hN < 0.72;
  const hasS: bool = wi == 0 || hS < 0.72;

  const ewZ: f64 = <f64>ej * EXP_CELL + Math.sin(fx * (PI2 / EXP_CELL)) * 16.0 * ((ej & 1) == 0 ? 1.0 : -1.0);
  const nsX: f64 = <f64>ei * EXP_CELL + Math.sin(fz * (PI2 / EXP_CELL)) * 16.0 * ((ei & 1) == 0 ? 1.0 : -1.0);
  const wEW: f64 = fz - ewZ;
  const wNS: f64 = fx - nsX;
  const dxN: f64 = fx - <f64>ei * EXP_CELL;
  const dzN: f64 = fz - <f64>ej * EXP_CELL;

  // Collect up to 3 deck layers at this (wx, wz): E-W mainline, N-S mainline, cloverleaf/slip ramp
  const dW: f64[] = [];
  const dS: f64[] = [];
  const dHW: f64[] = [];
  const dH: f64[] = [];
  const dFlags: i32[] = []; // bit0=mainline, bit1=isEW, bit2=noiseWall, bit3=gantry

  let gH: f64 = 12.0, gSm: f64 = 12.0;
  let evaluatedTerr: bool = false;
  let distI: i32 = 0;

  const hitEW: bool = Math.abs(wEW) <= EXP_HW + 0.15;
  const hitNS: bool = hasSeg && Math.abs(wNS) <= EXP_HW + 0.15;
  const nearIC: bool = (hasN || hasS) && Math.abs(dxN) < 84.0 && Math.abs(dzN) < 84.0;

  if (!hitEW && !hitNS && !nearIC) {
    sub++;
    continue;
  }

  ${inlineTerrainHeight('fx', 'fz', 'gH', 'gSm')}
  ${inlineDistrict('fx', 'fz', 'gSm', 'distI')}
  evaluatedTerr = true;
  const th: i32 = max<i32>(2, <i32>Math.round(gH));
  const hEW: f64 = Math.max(Math.max(gSm + 12.0, <f64>(WATER + 12)), gH + 6.0);
  const liftT: f64 = Math.max(0.0, Math.min(1.0, (Math.abs(dzN) - 76.0) / 110.0));
  const lift: f64 = <f64>LEVEL_GAP * (1.0 - liftT * liftT * (3.0 - 2.0 * liftT));
  const hNS: f64 = hEW + lift;

  if (hitEW) {
    const gnt: bool = (hasN || hasS) && Math.abs(Math.abs(dxN) - 104.0) < 0.6;
    dW.push(wEW); dS.push(fx); dHW.push(EXP_HW); dH.push(hEW);
    dFlags.push(1 | 2 | (distI >= 2 ? 4 : 0) | (gnt ? 8 : 0));
  }
  if (hitNS) {
    const gnt: bool = (hasN || hasS) && Math.abs(Math.abs(dzN) - 104.0) < 0.6;
    dW.push(wNS); dS.push(fz); dHW.push(EXP_HW); dH.push(hNS);
    dFlags.push(1 | (distI >= 2 ? 4 : 0) | (gnt ? 8 : 0));
  }
  if (nearIC) {
    const hHi: f64 = hEW + <f64>LEVEL_GAP;
    for (let q: i32 = 0; q < 4; q++) {
      const sx: f64 = (q & 1) == 0 ? 1.0 : -1.0;
      const sz: f64 = (q & 2) == 0 ? 1.0 : -1.0;
      if (sz < 0.0 && !hasN) continue;
      if (sz > 0.0 && !hasS) continue;
      // 270-deg helical cloverleaf loop at (sx*34, sz*34), R=26
      const lx2: f64 = dxN - sx * 34.0;
      const lz2: f64 = dzN - sz * 34.0;
      const drL: f64 = Math.sqrt(lx2 * lx2 + lz2 * lz2) - 26.0;
      if (Math.abs(drL) <= RAMP_HW + 0.15 && !(dxN * sx < 10.0 && dzN * sz < 10.0)) {
        const ang: f64 = Math.atan2(lz2 * sz, lx2 * sx);
        let u: f64 = (ang + PI * 0.5) / (PI * 1.5);
        if (u < 0.0) u += PI2 / (PI * 1.5);
        const uc: f64 = Math.max(0.0, Math.min(1.0, u));
        const hr: f64 = hEW + (hHi - hEW) * (uc * uc * (3.0 - 2.0 * uc));
        dW.push(drL); dS.push(uc * 122.0); dHW.push(RAMP_HW); dH.push(hr);
        dFlags.push(Math.abs(lx2) < Math.abs(lz2) ? 2 : 0);
      }
      // 90-deg sweeping outer slip ramp at (sx*76, sz*76), R=68
      if (dxN * sx >= 9.0 && dzN * sz >= 9.0) {
        const ox2: f64 = dxN - sx * 76.0;
        const oz2: f64 = dzN - sz * 76.0;
        const drO: f64 = Math.sqrt(ox2 * ox2 + oz2 * oz2) - 68.0;
        if (Math.abs(drO) <= RAMP_HW + 0.15) {
          const uO: f64 = Math.max(0.0, Math.min(1.0, Math.atan2(-oz2 * sz, -ox2 * sx) / (PI * 0.5)));
          const hs: f64 = hEW + (hHi - hEW) * (uO * uO * (3.0 - 2.0 * uO));
          dW.push(drO); dS.push(uO * 106.0); dHW.push(RAMP_HW); dH.push(hs);
          dFlags.push(uO < 0.5 ? 2 : 0);
        }
      }
    }
  }

  let dArtHere: f64 = 999.0;
  if (dW.length > 0) {
    ${inlineDistToAvenue('fx', 'fz', 'dArtHere')}
  }

  // Emit all active viaduct / interchange deck layers at (wx, wz)
  const gx0: i32 = wx * 8;
  const gz0: i32 = wz * 8;
  for (let di: i32 = 0; di < dW.length; di++) {
    const aw: f64 = Math.abs(dW[di]);
    const sC: f64 = dS[di];
    const hw: f64 = dHW[di];
    const hf: f64 = dH[di];
    const fl: i32 = dFlags[di];
    const isMain: bool = (fl & 1) != 0;
    const isEW: bool = (fl & 2) != 0;
    const hasWall: bool = (fl & 4) != 0;
    const isGnt: bool = (fl & 8) != 0;
    const h8: i32 = <i32>Math.round(hf * 8.0);
    const yBase: i32 = h8 >> 3;
    const sub8: i32 = h8 & 7;
    const gyTop: i32 = yBase * 8 + 8 + sub8;
    const isRim: bool = aw > hw - 1.15;

    ${pushS('wx', 'yBase', 'wz', 'isRim ? C_CONCRETE : C_EXP_ASPHALT')}
    if (aw <= hw - 0.9) { ${pushS('wx', 'yBase - 1', 'wz', 'C_GIRDER')} }
    if (aw <= hw - 2.3) { ${pushS('wx', 'yBase - 2', 'wz', 'C_GIRDER_SHADE')} }

    const pStep: i32 = isMain ? 32 : 24;
    const pW: f64 = isMain ? 4.5 : 0.0;
    const sMod: i32 = ((<i32>Math.round(sC) % pStep) + pStep) % pStep;
    if (sMod <= 1 && Math.abs(aw - pW) < 1.1 && dArtHere > ART_HW + 2.5) {
      for (let py: i32 = yBase - 3; py > th; py--) {
        ${pushS('wx', 'py', 'wz', 'py >= yBase - 4 ? C_CONC_SHADE : C_PIER')}
      }
    }

    // 0.125 m sloped ramp cap
    if (sub8 > 0) {
      const cCap: i32 = isRim ? C_CONCRETE : C_EXP_ASPHALT;
      for (let m: i32 = 0; m < 8; m += 2) {
        for (let n: i32 = 0; n < 8; n += 2) {
          ${pushM('gx0 + m', 'gyTop - 1', 'gz0 + n', 'cCap')}
          ${pushM('gx0 + m + 1', 'gyTop - 1', 'gz0 + n', 'cCap')}
        }
      }
    }

    // Center median Jersey barrier + amber reflectors + median lamps
    if (isMain && aw < 0.55) {
      const refl: bool = (((<i32>Math.round(sC) % 8) + 8) % 8) == 0;
      for (let st: i32 = 0; st < 8; st += 2) {
        const mx: i32 = isEW ? st : 3;
        const mz: i32 = isEW ? 3 : st;
        for (let ly: i32 = 0; ly < 6; ly++) {
          const cB: i32 = ly < 2 ? C_CONC_SHADE : (ly == 4 && refl ? C_REFLECTOR : C_PARAPET);
          const mB: i32 = (ly == 4 && refl) ? MAT_EMISSIVE : MAT_NORMAL;
          ${pushM('gx0 + mx', 'gyTop + ly', 'gz0 + mz', 'cB', 'mB')}
        }
        ${pushM('gx0 + mx', 'gyTop + 6', 'gz0 + mz', 'C_TITANIUM')}
      }
      if ((((<i32>Math.round(sC) % 42) + 42) % 42) == 21) {
        for (let ly: i32 = 7; ly < 36; ly += 2) { ${pushM('gx0 + 3', 'gyTop + ly', 'gz0 + 3', 'C_POLE')} }
        for (let sd: i32 = -5; sd <= 5; sd += 2) {
          const lxP: i32 = isEW ? gx0 + 3 : gx0 + 3 + sd;
          const lzP: i32 = isEW ? gz0 + 3 + sd : gz0 + 3;
          ${pushM('lxP', 'gyTop + 36', 'lzP', 'C_POLE')}
          if (abs<i32>(sd) >= 4) { ${pushM('lxP', 'gyTop + 35', 'lzP', 'C_LAMP', 'MAT_EMISSIVE')} }
        }
      }
    }

    // Outer Jersey parapet + thin 0.125 m translucent glass noise barrier
    if (aw >= hw - 0.85 && aw <= hw + 0.15) {
      const post: bool = (((<i32>Math.round(sC) % 4) + 4) % 4) == 0;
      const refl: bool = (((<i32>Math.round(sC) % 8) + 8) % 8) == 0;
      for (let st: i32 = 0; st < 8; st += 2) {
        const mx: i32 = isEW ? st : 4;
        const mz: i32 = isEW ? 4 : st;
        for (let ly: i32 = 0; ly < 6; ly++) {
          const cB: i32 = ly < 2 ? C_CONC_SHADE : (ly == 4 && refl ? C_REFLECTOR : C_PARAPET);
          const mB: i32 = (ly == 4 && refl) ? MAT_EMISSIVE : MAT_NORMAL;
          ${pushM('gx0 + mx', 'gyTop + ly', 'gz0 + mz', 'cB', 'mB')}
        }
        ${pushM('gx0 + mx', 'gyTop + 6', 'gz0 + mz', 'C_TITANIUM')}
        if (hasWall) {
          const wCol: i32 = post ? C_TITANIUM : C_NOISE_GLASS;
          const wMat: i32 = post ? MAT_NORMAL : MAT_NOISE_GLASS;
          for (let ly: i32 = 7; ly < 15; ly++) {
            ${pushM('gx0 + mx', 'gyTop + ly', 'gz0 + mz', 'wCol', 'wMat')}
          }
          ${pushM('gx0 + mx', 'gyTop + 15', 'gz0 + mz', 'C_TITANIUM')}
        }
      }
    }

    // Flush 0.125 m highway lane paint
    if (isMain) {
      const isY: bool = Math.abs(aw - 1.5) < 0.45;
      const isDash: bool = Math.abs(aw - 5.3) < 0.45 && ((<i32>Math.floor(sC / 6.0)) & 1) == 0;
      const isEdgeW: bool = Math.abs(aw - 8.7) < 0.45;
      if (isY || isDash || isEdgeW) {
        const lCol: i32 = isY ? C_PAINT_Y : C_PAINT_W;
        for (let st: i32 = 0; st < 8; st += 2) {
          const mx: i32 = isEW ? st : 4;
          const mz: i32 = isEW ? 4 : st;
          ${pushM('gx0 + mx', 'gyTop', 'gz0 + mz', 'lCol')}
        }
      }
    }

    // Overhead 0.125 m titanium sign gantry + emerald exit signs
    if (isGnt && isMain) {
      if (aw >= hw - 1.1 || aw < 0.55) {
        for (let ly: i32 = 7; ly < 42; ly += 2) { ${pushM('gx0 + 3', 'gyTop + ly', 'gz0 + 3', 'C_TITANIUM')} }
      }
      for (let st: i32 = 0; st < 8; st += 2) {
        const mx: i32 = isEW ? 3 : st;
        const mz: i32 = isEW ? st : 3;
        ${pushM('gx0 + mx', 'gyTop + 42', 'gz0 + mz', 'C_TITANIUM')}
        if (aw >= 1.8 && aw <= 8.2) {
          for (let sy: i32 = 36; sy < 42; sy++) {
            const txt: bool = (sy == 39) && (st == 2 || st == 4);
            ${pushM('gx0 + mx', 'gyTop + sy', 'gz0 + mz', 'txt ? C_SIGN_WHITE : C_SIGN_GREEN', 'txt ? MAT_EMISSIVE : MAT_NORMAL')}
          }
        }
      }
    }
  }

  sub++;
  if (dW.length > 0) colsDone++;
}`,
    },
  );
}

function buildSkytubeScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[3];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 128,
      maxQsItems: 64,
      maxQmItems: 148,
      maxScanChunksPerTick: 64,
    },
    {
      constants: `
const C_TUBE_TOP: i32 = 0xd4edff;
const C_TUBE_SIDE: i32 = 0xb0d8f5;
const C_WHITE: i32 = 0xdfe5ea;
const C_TITANIUM: i32 = 0xb6c2ce;
const C_TIT_MID: i32 = 0x8797a6;
const C_STEEL: i32 = 0x47535f;
const C_TRACK_BED: i32 = 0x2d3843;
const C_RAIL_SILVER: i32 = 0xcdd8e2;
const C_RAIL_GLOW: i32 = 0x5ee6ff;
const C_COLLAR_GLOW: i32 = 0xcaf4ff;
const C_SILL_GLOW: i32 = 0xc6f4ff;
const C_WIND_GLASS: i32 = 0xb8e0f8;
const C_GIRDER: i32 = 0xb3b9bc;
const C_GIRDER_SHADE: i32 = 0x8f979c;
const C_CONCRETE: i32 = 0xc6cacb;
const C_DARK_GLASS: i32 = 0x214059;
const MAT_TUBE_TOP: i32 = 79;
const MAT_TUBE_SIDE: i32 = 73;
const MAT_WIND_GLASS: i32 = 68;
const MAT_DARK_GLASS: i32 = 42;`,
      chunkHasWorkBlock: `
const _fxS: f64 = <f64>(activeCx * 16) + 8.0;
const _fzS: f64 = <f64>(activeCz * 16) + 8.0;
for (let _sid: i32 = 0; _sid < 2; _sid++) {
  let _tz0: f64 = 0.25 * _fxS + (_sid == 0 ? 220.0 : 1244.0) + Math.sin(_fxS * (PI2 / 2048.0) + (_sid == 0 ? 0.0 : 1.9)) * 44.0;
  _tz0 -= Math.floor(_tz0 / WORLD_LF) * WORLD_LF;
  let _dt: f64 = (_fzS - _tz0) + WORLD_LF * 0.5;
  _dt = _dt - Math.floor(_dt / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(_dt) < 22.0) { chunkWorkFlag = true; break; }
  let _mz0: f64 = -0.25 * _fxS + (_sid == 0 ? 560.0 : 1584.0) + Math.sin(_fxS * (PI2 / 2048.0) + (_sid == 0 ? 0.7 : 2.8)) * 34.0;
  _mz0 -= Math.floor(_mz0 / WORLD_LF) * WORLD_LF;
  let _dm: f64 = (_fzS - _mz0) + WORLD_LF * 0.5;
  _dm = _dm - Math.floor(_dm / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(_dm) < 18.0) { chunkWorkFlag = true; break; }
}`,
      desiredAltitudeBlock: `
desiredY = 74.0 + CRUISE_CLEARANCE;
for (let _sid: i32 = 0; _sid < 2; _sid++) {
  let _tz0: f64 = 0.25 * nx + (_sid == 0 ? 220.0 : 1244.0) + Math.sin(nx * (PI2 / 2048.0) + (_sid == 0 ? 0.0 : 1.9)) * 44.0;
  _tz0 -= Math.floor(_tz0 / WORLD_LF) * WORLD_LF;
  let _dt: f64 = (nz - _tz0) + WORLD_LF * 0.5;
  _dt = _dt - Math.floor(_dt / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(_dt) < 24.0) {
    desiredY = 72.0 + Math.sin(nx * (PI2 / 1024.0) + (_sid == 0 ? 0.0 : 2.1)) * 9.0 + CRUISE_CLEARANCE;
    break;
  }
  let _mz0: f64 = -0.25 * nx + (_sid == 0 ? 560.0 : 1584.0) + Math.sin(nx * (PI2 / 2048.0) + (_sid == 0 ? 0.7 : 2.8)) * 34.0;
  _mz0 -= Math.floor(_mz0 / WORLD_LF) * WORLD_LF;
  let _dm: f64 = (nz - _mz0) + WORLD_LF * 0.5;
  _dm = _dm - Math.floor(_dm / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(_dm) < 20.0) {
    desiredY = 50.0 + Math.sin(nx * (PI2 / 1024.0) + (_sid == 0 ? 0.0 : 1.4)) * 5.0 + CRUISE_CLEARANCE;
  }
}`,
      stepChunkWorkBlock: `
const fxMid: f64 = <f64>(activeCx * 16) + 8.0;
const fzMid: f64 = <f64>(activeCz * 16) + 8.0;
const xStart: f64 = <f64>(activeCx * 16);
const zMin: f64 = <f64>(activeCz * 16) - 1.0;
const zMax: f64 = <f64>(activeCz * 16) + 17.0;

let activeTube: i32 = -1;
let activeTrack: i32 = -1;
for (let sid: i32 = 0; sid < 2; sid++) {
  let tz0: f64 = 0.25 * fxMid + (sid == 0 ? 220.0 : 1244.0) + Math.sin(fxMid * (PI2 / 2048.0) + (sid == 0 ? 0.0 : 1.9)) * 44.0;
  tz0 -= Math.floor(tz0 / WORLD_LF) * WORLD_LF;
  let dt2: f64 = (fzMid - tz0) + WORLD_LF * 0.5;
  dt2 = dt2 - Math.floor(dt2 / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(dt2) < 22.0) activeTube = sid;

  let mz0: f64 = -0.25 * fxMid + (sid == 0 ? 560.0 : 1584.0) + Math.sin(fxMid * (PI2 / 2048.0) + (sid == 0 ? 0.7 : 2.8)) * 34.0;
  mz0 -= Math.floor(mz0 / WORLD_LF) * WORLD_LF;
  let dm2: f64 = (fzMid - mz0) + WORLD_LF * 0.5;
  dm2 = dm2 - Math.floor(dm2 / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
  if (Math.abs(dm2) < 18.0) activeTrack = sid;
}

let rCur: i32 = <i32>state.getNumber("subR", 0);
let slicesDone: i32 = 0;
if (activeTube < 0 && activeTrack < 0) {
  sub = CHUNK_WORK_STEPS;
}

while (sub < 128 && slicesDone < 6 && (qM.length / 5) < MAX_QM_ITEMS - 6 && (qS.length / 5) < MAX_QS_ITEMS - 6 && ((qS.length + qM.length) / 5) < 168) {
  const x: f64 = xStart + (<f64>sub + 0.5) * 0.125;
  let pausedSlice: bool = false;

  if (activeTube >= 0) {
    const tOff: f64 = activeTube == 0 ? 220.0 : 1244.0;
    const tPh: f64 = activeTube == 0 ? 0.0 : 1.9;
    const yPh: f64 = activeTube == 0 ? 0.0 : 2.1;
    let zc: f64 = 0.25 * x + tOff + Math.sin(x * (PI2 / 2048.0) + tPh) * 44.0;
    zc -= Math.floor(zc / WORLD_LF) * WORLD_LF;
    let dzC: f64 = (zc - fzMid) + WORLD_LF * 0.5;
    dzC = dzC - Math.floor(dzC / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
    if (Math.abs(dzC) < 16.0) {
      const yc: f64 = 72.0 + Math.sin(x * (PI2 / 1024.0) + yPh) * 9.0;
      const dzDx: f64 = 0.25 + Math.cos(x * (PI2 / 2048.0) + tPh) * (44.0 * PI2 / 2048.0);
      const dyDx: f64 = Math.cos(x * (PI2 / 1024.0) + yPh) * (9.0 * PI2 / 1024.0);
      const tLen: f64 = Math.sqrt(1.0 + dyDx * dyDx + dzDx * dzDx);
      const tx: f64 = 1.0 / tLen;
      const ty: f64 = dyDx / tLen;
      const tz: f64 = dzDx / tLen;
      const bLen: f64 = Math.sqrt(tz * tz + tx * tx);
      const bx: f64 = tz / bLen;
      const bz: f64 = -tx / bLen;
      const ux: f64 = ty * bz;
      const uy: f64 = tz * bx - tx * bz;
      const uz: f64 = -ty * bx;

      const sCoord: f64 = x * 1.04;
      let ringPhase: f64 = sCoord - Math.floor(sCoord / 16.0) * 16.0;
      if (ringPhase < 0.0) ringPhase += 16.0;
      const isMajor: bool = ringPhase < 1.5;
      const isSecHoop: bool = !isMajor && (Math.abs(ringPhase - 5.33) < 0.14 || Math.abs(ringPhase - 10.67) < 0.14);
      const isGroove: bool = ringPhase >= 0.55 && ringPhase <= 0.95;
      const isBevel: bool = ringPhase < 0.25 || ringPhase > 1.25;
      const isSillDash: bool = (sCoord - Math.floor(sCoord / 4.0) * 4.0) < 0.5;
      const isCoilLit: bool = (sCoord - Math.floor(sCoord)) < 0.5;
      const isCenterDash: bool = (sCoord - Math.floor(sCoord / 3.0) * 3.0) < 0.55;

      // 0..191: Razor-thin 0.125 m crystal glass shell + machined collars + secondary hoops + keel
      while (rCur < 192) {
        if ((qM.length / 5) >= MAX_QM_ITEMS - 4) { pausedSlice = true; break; }
        const ang: f64 = (<f64>rCur / 192.0) * PI2;
        const ca: f64 = Math.cos(ang);
        const sa: f64 = Math.sin(ang);
        const rnx: f64 = bx * ca + ux * sa;
        const rny: f64 = uy * sa;
        const rnz: f64 = bz * ca + uz * sa;
        const px: f64 = x + rnx * TUBE_R;
        const py: f64 = yc + rny * TUBE_R;
        const pz: f64 = zc + rnz * TUBE_R;
        let pzOff: f64 = (pz - fzMid) + WORLD_LF * 0.5;
        pzOff = pzOff - Math.floor(pzOff / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
        const pzLoc: f64 = fzMid + pzOff;
        if (pzLoc >= zMin && pzLoc <= zMax) {
          if (isMajor) {
            const sideL: bool = !isBevel && !isGroove && Math.abs(sa) < 0.16;
            const oCol: i32 = sideL ? C_COLLAR_GLOW : isGroove ? C_STEEL : isBevel ? C_TITANIUM : C_WHITE;
            const oMat: i32 = sideL ? MAT_EMISSIVE : MAT_NORMAL;
            const rOut: f64 = TUBE_R + (isBevel ? 0.375 : isGroove ? 0.5 : 0.625);
            ${pushMF('px', 'py', 'pz', 'C_TIT_MID')}
            ${pushMF('x + rnx * rOut', 'yc + rny * rOut', 'zc + rnz * rOut', 'oCol', 'oMat')}
          } else if (isSecHoop) {
            ${pushMF('px', 'py', 'pz', 'C_TITANIUM')}
            ${pushMF('x + rnx * (TUBE_R + 0.125)', 'yc + rny * (TUBE_R + 0.125)', 'zc + rnz * (TUBE_R + 0.125)', 'C_WHITE')}
          } else if (sa > -0.44) {
            const isStr: bool = sa > 0.992 || (sa > 0.0 && Math.abs(Math.abs(ca) - 0.55) < 0.025) || Math.abs(sa - 0.20) < 0.025;
            const isSill: bool = sa <= -0.38;
            if (isStr) {
              ${pushMF('px', 'py', 'pz', 'C_TITANIUM')}
              ${pushMF('x + rnx * (TUBE_R + 0.125)', 'yc + rny * (TUBE_R + 0.125)', 'zc + rnz * (TUBE_R + 0.125)', 'C_WHITE')}
            } else if (isSill) {
              ${pushMF('px', 'py', 'pz', 'C_WHITE')}
              ${pushMF('x + rnx * (TUBE_R + 0.125)', 'yc + rny * (TUBE_R + 0.125)', 'zc + rnz * (TUBE_R + 0.125)', 'isSillDash ? C_SILL_GLOW : C_TITANIUM', 'isSillDash ? MAT_EMISSIVE : MAT_NORMAL')}
            } else {
              ${pushMF('px', 'py', 'pz', 'sa > 0.34 ? C_TUBE_TOP : C_TUBE_SIDE', 'sa > 0.34 ? MAT_TUBE_TOP : MAT_TUBE_SIDE')}
            }
          } else {
            const isStrk: bool = (sa < -0.72 && Math.abs(Math.abs(ca) - 0.24) < 0.035) || (sa < -0.94 && Math.abs(ca) < 0.10);
            const hCol: i32 = sa > -0.70 ? C_WHITE : sa > -0.86 ? C_TITANIUM : C_TIT_MID;
            ${pushMF('px', 'py', 'pz', 'hCol')}
            if (isStrk) {
              ${pushMF('x + rnx * (TUBE_R + 0.125)', 'yc + rny * (TUBE_R + 0.125)', 'zc + rnz * (TUBE_R + 0.125)', 'C_STEEL')}
            }
          }
        }
        rCur++;
      }
      if (pausedSlice) break;

      // 192..275: Hollow interior dual-lane 0.125 m maglev deck + silver rails + glowing cyan coils
      const uDeck: f64 = -TUBE_R * 0.45;
      const dxB: f64 = x + ux * uDeck;
      const dyB: f64 = yc + uy * uDeck;
      const dzB: f64 = zc + uz * uDeck;
      while (rCur < 276) {
        if ((qM.length / 5) >= MAX_QM_ITEMS - 4) { pausedSlice = true; break; }
        const bb: f64 = -5.1 + (<f64>(rCur - 192) / 83.0) * 10.2;
        const ab: f64 = Math.abs(bb);
        const px: f64 = dxB + bx * bb;
        const pz: f64 = dzB + bz * bb;
        let pzOff: f64 = (pz - fzMid) + WORLD_LF * 0.5;
        pzOff = pzOff - Math.floor(pzOff / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
        const pzLoc: f64 = fzMid + pzOff;
        if (pzLoc >= zMin && pzLoc <= zMax) {
          if (ab >= 3.85) {
            ${pushMF('px', 'dyB + 0.125', 'pz', 'ab < 4.02 ? C_WHITE : C_TIT_MID')}
            ${pushMF('px', 'dyB + 0.25', 'pz', 'C_TITANIUM')}
          } else {
            ${pushMF('px', 'dyB', 'pz', 'C_TRACK_BED')}
            if (ab <= 0.22) {
              ${pushMF('px', 'dyB + 0.125', 'pz', 'C_TITANIUM')}
              ${pushMF('px', 'dyB + 0.25', 'pz', 'ab < 0.09 && isCenterDash ? C_RAIL_GLOW : C_WHITE', 'ab < 0.09 && isCenterDash ? MAT_EMISSIVE : MAT_NORMAL')}
            } else if (Math.abs(ab - 1.46) < 0.09 || Math.abs(ab - 2.74) < 0.09) {
              ${pushMF('px', 'dyB + 0.125', 'pz', 'C_TIT_MID')}
              ${pushMF('px', 'dyB + 0.25', 'pz', 'C_RAIL_SILVER')}
            } else if (Math.abs(ab - 2.10) < 0.18) {
              ${pushMF('px', 'dyB + 0.125', 'pz', 'isCoilLit ? C_RAIL_GLOW : C_STEEL', 'isCoilLit ? MAT_EMISSIVE : MAT_NORMAL')}
            }
          }
        }
        rCur++;
      }
      if (pausedSlice) break;

      // Sculpted pylon column every 80 m (clear of avenues & expressways)
      if ((sub & 7) == 0 && (((<i32>Math.floor(x) % 80) + 80) % 80) == 0 && rCur < 360) {
        const px0: i32 = <i32>Math.round(x);
        const pz0: i32 = <i32>Math.round(zc);
        let dA: f64 = 999.0, dE: f64 = 999.0;
        ${inlineDistToAvenue('<f64>px0', '<f64>pz0', 'dA')}
        ${inlineDistToExpressway('<f64>px0', '<f64>pz0', 'dE')}
        if (dA > ART_HW + 5.0 && dE > EXP_HW + 6.0) {
          let gndF: f64 = 12.0;
          ${inlineTerrainHeight('<f64>px0', '<f64>pz0', 'gndF')}
          const gnd: i32 = max<i32>(2, <i32>Math.round(gndF));
          const cradleBot: i32 = <i32>Math.floor(yc - TUBE_R - 2.0);
          let py: i32 = gnd + 1 + (rCur - 276);
          while (py <= cradleBot) {
            if ((qS.length / 5) >= MAX_QS_ITEMS - 10) { pausedSlice = true; break; }
            const band: bool = (py % 6) == 0;
            for (let ddx: i32 = -2; ddx <= 2; ddx++) {
              for (let ddz: i32 = -2; ddz <= 2; ddz++) {
                if (abs<i32>(ddx) == 2 && abs<i32>(ddz) == 2) continue;
                const edge: bool = abs<i32>(ddx) == 2 || abs<i32>(ddz) == 2;
                const glassSlot: bool = !band && edge && (ddx == 0 || ddz == 0);
                ${pushS('px0 + ddx', 'py', 'pz0 + ddz', 'band ? C_WHITE : (glassSlot ? C_DARK_GLASS : C_CONCRETE)', 'glassSlot ? MAT_DARK_GLASS : MAT_NORMAL')}
              }
            }
            py++;
            rCur = 276 + (py - (gnd + 1));
          }
          if (pausedSlice) break;
        }
      }
    }
  }

  // Open twin maglev guideway with translucent glass wind-screens
  if (activeTrack >= 0 && !pausedSlice) {
    const mOff: f64 = activeTrack == 0 ? 560.0 : 1584.0;
    const mPh: f64 = activeTrack == 0 ? 0.7 : 2.8;
    const myPh: f64 = activeTrack == 0 ? 0.0 : 1.4;
    let zt: f64 = -0.25 * x + mOff + Math.sin(x * (PI2 / 2048.0) + mPh) * 34.0;
    zt -= Math.floor(zt / WORLD_LF) * WORLD_LF;
    let dzT: f64 = (zt - fzMid) + WORLD_LF * 0.5;
    dzT = dzT - Math.floor(dzT / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
    if (Math.abs(dzT) < 14.0) {
      const yt: f64 = 50.0 + Math.sin(x * (PI2 / 1024.0) + myPh) * 5.0;
      const yInt: i32 = <i32>Math.floor(yt);
      const dzDx: f64 = -0.25 + Math.cos(x * (PI2 / 2048.0) + mPh) * (34.0 * PI2 / 2048.0);
      const bLen: f64 = Math.sqrt(1.0 + dzDx * dzDx);
      const rrx: f64 = -dzDx / bLen;
      const rrz: f64 = 1.0 / bLen;
      const isPost: bool = (((<i32>Math.floor(x) % 5) + 5) % 5) == 0;
      const isCoilLit: bool = (<i32>Math.floor(x) & 1) == 0;

      if ((sub & 7) == 0 && rCur < 400) {
        for (let w: i32 = -1; w <= 1; w++) {
          const sx: i32 = <i32>Math.round(x + rrx * <f64>w);
          const sz: i32 = <i32>Math.round(zt + rrz * <f64>w);
          ${pushS('sx', 'yInt - 1', 'sz', 'C_GIRDER')}
          ${pushS('sx', 'yInt - 2', 'sz', 'C_GIRDER_SHADE')}
        }
      }
      let tIdx: i32 = rCur >= 400 ? rCur - 400 : 0;
      while (tIdx < 68) {
        if ((qM.length / 5) >= MAX_QM_ITEMS - 8) { pausedSlice = true; break; }
        const w: f64 = -4.2 + (<f64>tIdx / 67.0) * 8.4;
        const aw: f64 = Math.abs(w);
        const mxF: f64 = x + rrx * w;
        const mzF: f64 = zt + rrz * w;
        let mzOff: f64 = (mzF - fzMid) + WORLD_LF * 0.5;
        mzOff = mzOff - Math.floor(mzOff / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
        const mzLoc: f64 = fzMid + mzOff;
        if (mzLoc >= zMin && mzLoc <= zMax) {
          if (aw >= 1.05 && aw <= 4.05) {
            const isEdge: bool = aw > 3.72 || aw < 1.32;
            const isRail: bool = Math.abs(aw - 1.75) < 0.11 || Math.abs(aw - 3.25) < 0.11;
            const isCoil: bool = Math.abs(aw - 2.50) < 0.16;
            ${pushMF('mxF', 'yt', 'mzF', 'isEdge ? C_TITANIUM : C_WHITE')}
            ${pushMF('mxF', 'yt - 0.375', 'mzF', 'C_GIRDER_SHADE')}
            if (isRail) { ${pushMF('mxF', 'yt + 0.125', 'mzF', 'C_RAIL_SILVER')} }
            else if (isCoil && isCoilLit) { ${pushMF('mxF', 'yt + 0.125', 'mzF', 'C_RAIL_GLOW', 'MAT_EMISSIVE')} }
          } else if (aw >= 4.05 && aw <= 4.22) {
            for (let ly: i32 = 1; ly <= 5; ly++) {
              ${pushMF('mxF', 'yt + <f64>ly * 0.125', 'mzF', 'isPost ? C_TITANIUM : C_WIND_GLASS', 'isPost ? MAT_NORMAL : MAT_WIND_GLASS')}
            }
            ${pushMF('mxF', 'yt + 0.75', 'mzF', 'C_WHITE')}
          }
        }
        tIdx++;
      }
      if (pausedSlice) { rCur = 400 + tIdx; break; }
    }
  }

  if (pausedSlice) break;
  rCur = 0;
  sub++;
  slicesDone++;
}
state.setNumber("subR", <f64>rCur);`,
    },
  );
}

function buildBuildingScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[4];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 256,
      maxQsItems: 172,
      maxQmItems: 40,
      maxScanChunksPerTick: 32,
    },
    {
      constants: `
const C_WHITE: i32 = 0xdfe5ea;
const C_WARM_WHITE: i32 = 0xd8ddd9;
const C_CONCRETE: i32 = 0xc6cacb;
const C_SHADE: i32 = 0x9ea6ab;
const C_TITANIUM: i32 = 0xb6c2ce;
const C_STEEL_DARK: i32 = 0x47535f;
const C_TIMBER: i32 = 0xb18b64;
const C_GRASS_TOP: i32 = 0x4a8233;
const C_PAVING: i32 = 0xccc6b8;
const C_DARK_GLASS: i32 = 0x214059;
const C_DOME_GLASS: i32 = 0xbce3fa;
const C_BRIDGE_GLASS: i32 = 0xc8e8fa;
const C_RAIL_GLASS: i32 = 0xb8e0f8;
const C_WARM_GLOW: i32 = 0xffdca3;
const C_COOL_GLOW: i32 = 0xaee8ff;
const C_HOLO_CYAN: i32 = 0x2fd8ff;
const C_HOLO_VIOLET: i32 = 0x9f56ff;
const MAT_DARK_GLASS: i32 = 42;
const MAT_DOME_GLASS: i32 = 68;
const MAT_BRIDGE_GLASS: i32 = 70;
const MAT_RAIL_GLASS: i32 = 68;
const PAL_GLASS: i32[] = [0x2a547a, 0x21486b, 0x34638a, 0x234c5f, 0x3a5f7d];
const PAL_ALT: i32[] = [0x36668f, 0x2e5b82, 0x44769e, 0x305e73, 0x4a7392];
const PAL_FRAME: i32[] = [0xdce3e9, 0xd4dce3, 0xe0e6eb, 0xd8dfdc, 0xe4e2dc];
const PAL_SLAB: i32[] = [0xbec8d1, 0xb4bfc8, 0xc5cfd7, 0xb8c3bf, 0xc9c5bc];
const bCx: i32[] = [];
const bCz: i32[] = [];
const bBase: i32[] = [];
const bRad: i32[] = [];
const bH: i32[] = [];
const bFam: i32[] = [];
const bPal: i32[] = [];
const bHolo: i32[] = [];`,
      chunkHasWorkBlock: `
bCx.length = 0; bCz.length = 0; bBase.length = 0; bRad.length = 0;
bH.length = 0; bFam.length = 0; bPal.length = 0; bHolo.length = 0;
const _fxB: f64 = <f64>(activeCx * 16) + 8.0;
const _fzB: f64 = <f64>(activeCz * 16) + 8.0;
const _baC: i32 = <i32>Math.floor((_fxB - 64.0) / ART_CELL);
const _bbC: i32 = <i32>Math.floor((_fzB - 64.0) / ART_CELL);
for (let _bs: i32 = 0; _bs < 4; _bs++) {
  ${inlineEvalUrbanLot('_baC', '_bbC', '_bs')}
  if (!gLotValid || gLotIsPark) continue;
  const _bdx: f64 = _fxB - <f64>gLotCx;
  const _bdz: f64 = _fzB - <f64>gLotCz;
  const _br: f64 = <f64>gLotRadius + 16.0;
  if (_bdx * _bdx + _bdz * _bdz <= _br * _br) {
    bCx.push(gLotCx); bCz.push(gLotCz); bBase.push(gLotBase);
    bRad.push(gLotRadius); bH.push(gLotHeight); bFam.push(gLotFamily);
    bPal.push(gLotPal); bHolo.push(gLotHolo ? 1 : 0);
    chunkWorkFlag = true;
  }
}`,
      desiredAltitudeBlock: `
const _baseHint: f64 = bBase.length > 0 ? <f64>bBase[0] : 24.0;
desiredY = Math.max(_baseHint, state.getNumber("workY", _baseHint)) + CRUISE_CLEARANCE;`,
      stepChunkWorkBlock: `
let yCur: i32 = <i32>state.getNumber("subY", -1);
let colsDone: i32 = 0;
if (bCx.length == 0) sub = CHUNK_WORK_STEPS;

while (sub < 256 && colsDone < 14 && (qS.length / 5) < MAX_QS_ITEMS && (qM.length / 5) < MAX_QM_ITEMS - 8 && ((qS.length + qM.length) / 5) < 176) {
  const lx: i32 = sub & 15;
  const lz: i32 = sub >> 4;
  const wx: i32 = activeCx * 16 + lx;
  const wz: i32 = activeCz * 16 + lz;
  const fx: f64 = <f64>wx + 0.5;
  const fz: f64 = <f64>wz + 0.5;

  let hitIdx: i32 = -1;
  for (let bi: i32 = 0; bi < bCx.length; bi++) {
    const dxT: f64 = fx - <f64>bCx[bi];
    const dzT: f64 = fz - <f64>bCz[bi];
    const rr: f64 = <f64>bRad[bi] + 3.0;
    if (dxT * dxT + dzT * dzT <= rr * rr) { hitIdx = bi; break; }
  }
  if (hitIdx < 0) {
    sub++;
    yCur = -1;
    continue;
  }

  const dx: f64 = <f64>(wx - bCx[hitIdx]);
  const dz: f64 = <f64>(wz - bCz[hitIdx]);
  const adx: f64 = Math.abs(dx);
  const adz: f64 = Math.abs(dz);
  const distB: f64 = Math.sqrt(dx * dx + dz * dz);
  const R: f64 = <f64>bRad[hitIdx];
  const fam: i32 = bFam[hitIdx];
  const base: i32 = bBase[hitIdx];
  const height: i32 = bH[hitIdx];
  const yTop: i32 = min<i32>(WORLD_H - 6, base + height);
  const pal: i32 = bPal[hitIdx];
  const holo: bool = bHolo[hitIdx] != 0;

  let thF: f64 = 12.0;
  ${inlineTerrainHeight('fx', 'fz', 'thF')}
  const yStart: i32 = max<i32>(2, <i32>Math.round(thF)) + 1;
  const frameC: i32 = PAL_FRAME[pal];
  const slabC: i32 = PAL_SLAB[pal];
  const glassA: i32 = PAL_GLASS[pal];
  const glassB: i32 = PAL_ALT[pal];

  if (yCur < yStart) yCur = yStart;
  if (yCur == yStart && distB > R - 0.2 && distB <= R + 2.6) {
    ${pushS('wx', 'yStart', 'wz', 'C_PAVING')}
    sub++;
    yCur = -1;
    colsDone++;
    continue;
  }

  const onHolo: bool = holo && adx <= 3.0 && Math.abs(dz - (R - 0.5)) < 1.0;
  const yEnd: i32 = fam == 2 ? min<i32>(WORLD_H - 4, yTop + 12) : yTop;
  let colDone: bool = true;

  while (yCur <= yEnd) {
    if ((qS.length / 5) >= MAX_QS_ITEMS || (qM.length / 5) >= MAX_QM_ITEMS - 6) {
      colDone = false;
      break;
    }
    const k: i32 = yCur - base;
    let place: bool = false;
    let colB: i32 = frameC;
    let matB: i32 = MAT_NORMAL;

    if (fam == 0) {
      const rad: f64 = (height >= 28 && k >= height / 2) ? R - 2.5 : R;
      const isSlab: bool = k <= 0 || (k % 4) == 0 || yCur == yTop;
      const curR: f64 = isSlab ? rad + 0.8 : rad;
      if (yCur <= yTop && distB <= curR) {
        place = true;
        if (yCur == yTop) colB = distB > curR - 1.2 ? C_WHITE : distB < 2.2 ? C_CONCRETE : C_GRASS_TOP;
        else if (isSlab) colB = distB > rad - 0.6 ? C_WHITE : C_CONCRETE;
        else if (distB > rad - 1.2) { colB = C_DARK_GLASS; matB = MAT_DARK_GLASS; }
        else if (distB > rad - 2.2) {
          let hl: f64 = 0.0;
          ${inlineHash('wx >> 1', 'wz + yCur * 7', '61', 'hl')}
          colB = hl < 0.24 ? C_WARM_GLOW : C_SHADE;
          matB = hl < 0.24 ? MAT_EMISSIVE : MAT_NORMAL;
        } else colB = C_CONCRETE;
      }
    } else if (fam == 1) {
      const t: f64 = Math.max(0.0, Math.min(1.0, <f64>k / Math.max(1.0, <f64>height)));
      const rx: f64 = R * (1.0 - t * 0.28);
      const rz: f64 = R * 0.65 * (1.0 - t * 0.22);
      const ell: f64 = (dx * dx) / Math.max(4.0, rx * rx) + (dz * dz) / Math.max(4.0, rz * rz);
      if (yCur <= yTop && ell <= 1.0) {
        place = true;
        const fin: bool = ell > 0.78 && ((abs<i32>(wx) % 3) == 0 || yCur == yTop || (k % 5) == 0);
        if (fin || k <= 1) colB = C_WHITE;
        else if (ell > 0.78) { colB = (k & 1) == 0 ? glassA : glassB; matB = MAT_DARK_GLASS; }
        else if (ell > 0.56) {
          let hl: f64 = 0.0;
          ${inlineHash('wx >> 1', 'wz + yCur * 11', '63', 'hl')}
          colB = hl < 0.28 ? (k < 5 ? C_COOL_GLOW : C_WARM_GLOW) : slabC;
          matB = hl < 0.28 ? MAT_EMISSIVE : MAT_NORMAL;
        } else colB = C_CONCRETE;
      }
    } else if (fam == 2) {
      if (yCur > yTop) {
        if (adx <= 0.6 && adz <= 0.6) {
          place = true;
          colB = yCur >= yEnd - 1 ? C_COOL_GLOW : C_TITANIUM;
          matB = yCur >= yEnd - 1 ? MAT_EMISSIVE : MAT_NORMAL;
        }
      } else {
        const sb: f64 = k > (height * 3) / 4 ? 3.0 : k > height / 2 ? 1.5 : 0.0;
        const hw: f64 = Math.max(3.0, R * 0.72 - sb);
        const hd: f64 = Math.max(3.0, R * 0.66 - sb);
        if (adx <= hw && adz <= hd && (adx + adz) <= (hw + hd - 2.2)) {
          place = true;
          const onShell: bool = adx >= hw - 1.0 || adz >= hd - 1.0 || (adx + adz) >= (hw + hd - 3.2);
          const corner: bool = (adx >= hw - 1.2 && adz >= hd - 2.2) || (adz >= hd - 1.2 && adx >= hw - 2.2);
          if (yCur == yTop || corner || (k % 6) == 0) colB = frameC;
          else if (onShell) { colB = ((wx + wz) & 1) == 0 ? glassA : glassB; matB = 38; }
          else if (adx >= hw - 2.2 || adz >= hd - 2.2) {
            let hl: f64 = 0.0;
            ${inlineHash('wx >> 1', 'wz + yCur * 13', '67', 'hl')}
            colB = hl < 0.25 ? (k < 4 || yCur >= yTop - 2 ? C_COOL_GLOW : C_WARM_GLOW) : slabC;
            matB = hl < 0.25 ? MAT_EMISSIVE : MAT_NORMAL;
          } else colB = C_CONCRETE;
        }
      }
    } else if (fam == 3) {
      const nyD: f64 = (<f64>max<i32>(0, k)) / Math.max(1.0, <f64>height);
      const ell3: f64 = (distB * distB) / Math.max(9.0, R * R) + nyD * nyD;
      if (yCur <= yTop && distB <= R) {
        if (k <= 0) { place = true; colB = C_PAVING; }
        else if (ell3 <= 1.02 && ell3 >= 0.78) {
          place = true;
          const rib: bool = Math.abs(Math.sin(Math.atan2(dz, dx) * 4.0)) < 0.14 || Math.abs(nyD - 0.35) < 0.08 || Math.abs(nyD - 0.70) < 0.08;
          colB = rib ? C_WHITE : C_DOME_GLASS;
          matB = rib ? MAT_NORMAL : MAT_DOME_GLASS;
        } else if (k <= 3 && distB <= 3.0) {
          place = true;
          colB = k == 3 ? C_WARM_GLOW : C_WARM_WHITE;
          matB = k == 3 ? MAT_EMISSIVE : MAT_NORMAL;
        }
      }
    } else if (fam == 4) {
      const by0: i32 = base + (height * 58) / 100;
      const by1: i32 = by0 + 5;
      const inL: bool = Math.abs(dx + R * 0.48) <= 4.5 && adz <= 5.5;
      const inR: bool = Math.abs(dx - R * 0.48) <= 4.5 && adz <= 5.5;
      const inBr: bool = yCur >= by0 && yCur <= by1 && adx <= R * 0.48 && adz <= 3.0;
      if (yCur <= yTop && (inL || inR)) {
        place = true;
        const ldx: f64 = Math.abs(dx - (inL ? -R * 0.48 : R * 0.48));
        const edge: bool = ldx >= 3.6 || adz >= 4.6;
        if (yCur == yTop) colB = edge ? C_WHITE : C_GRASS_TOP;
        else if ((k % 4) == 0 || k <= 0) colB = frameC;
        else if (edge) { colB = glassA; matB = MAT_DARK_GLASS; }
        else colB = C_CONCRETE;
      } else if (inBr) {
        place = true;
        if (yCur == by0) colB = C_WHITE;
        else if (yCur == by1) colB = adz >= 2.2 ? C_WHITE : C_GRASS_TOP;
        else if (adz >= 2.2) { colB = C_BRIDGE_GLASS; matB = MAT_BRIDGE_GLASS; }
        else { colB = C_COOL_GLOW; matB = MAT_EMISSIVE; }
      }
    } else {
      const hw: f64 = R * 0.78;
      const hd: f64 = R * 0.68;
      if (yCur <= yTop && adx <= hw && adz <= hd) {
        place = true;
        const edge: bool = adx >= hw - 1.0 || adz >= hd - 1.0;
        if (yCur == yTop) colB = edge ? C_WARM_WHITE : C_GRASS_TOP;
        else if (k <= 0) colB = C_PAVING;
        else if (edge) {
          const post: bool = (abs<i32>(wx + wz) % 3) == 0;
          colB = post ? C_TIMBER : C_DOME_GLASS;
          matB = post ? MAT_NORMAL : 52;
        } else if (k == 1 && distB < 3.0) {
          colB = C_WARM_GLOW; matB = MAT_EMISSIVE;
        } else place = false;
      }
    }

    if (onHolo && k >= 10 && k <= min<i32>(height - 4, 34)) {
      place = true;
      const rim: bool = k == 10 || k == min<i32>(height - 4, 34) || adx >= 2.6;
      colB = rim ? C_STEEL_DARK : (((k + wx) & 3) == 0 ? C_HOLO_VIOLET : C_HOLO_CYAN);
      matB = rim ? MAT_NORMAL : MAT_EMISSIVE;
    }

    if (place) {
      ${pushS('wx', 'yCur', 'wz', 'colB', 'matB')}
      state.setNumber("workY", <f64>yCur);
    }

    // 0.125 m rooftop glass balustrade / titanium cornice parapet
    if (yCur == yTop && (fam == 0 || fam == 2)) {
      const rim0: bool = fam == 0 && Math.abs(distB - (R + 0.3)) < 0.7;
      const rim2: bool = fam == 2 && (Math.abs(adx - Math.max(3.0, R * 0.72 - 3.0)) < 0.8 || Math.abs(adz - Math.max(3.0, R * 0.66 - 3.0)) < 0.8);
      if (rim0 || rim2) {
        const gx0: i32 = wx * 8;
        const gz0: i32 = wz * 8;
        const gy0: i32 = (yTop + 1) * 8;
        for (let ly: i32 = 0; ly < 5; ly++) {
          ${pushM('gx0 + 3', 'gy0 + ly', 'gz0 + 3', 'fam == 0 ? (ly == 4 ? C_TITANIUM : C_RAIL_GLASS) : C_TITANIUM', '(fam == 0 && ly < 4) ? MAT_RAIL_GLASS : MAT_NORMAL')}
        }
      }
    }
    yCur++;
  }
  if (!colDone) break;
  yCur = -1;
  sub++;
  colsDone++;
}
state.setNumber("subY", <f64>yCur);`,
    },
  );
}

function buildEcologyScript(): string {
  const spec = SKYWEAVE_DRONE_SPECS[5];
  return assembleSkyweaveDroneScript(
    {
      roleName: spec.roleLabel,
      beamColor: spec.beamColor,
      cruiseClearance: spec.cruiseClearance,
      maxSubSteps: 256,
      maxQsItems: 48,
      maxQmItems: 112,
      maxScanChunksPerTick: 16,
    },
    {
      constants: `
const C_PAVING: i32 = 0xccc6b8;
const C_WHITE: i32 = 0xdfe5ea;
const C_TITANIUM: i32 = 0xb6c2ce;
const C_STEEL_DARK: i32 = 0x47535f;
const C_POND_WATER: i32 = 0x2f8fb0;
const C_BOLLARD_GLOW: i32 = 0xffdca3;
const C_WOOD_BENCH: i32 = 0x86654a;
const MAT_POND: i32 = 50;
const BARK_COLS: i32[] = [0x514035, 0x674d39, 0x86654a];
const LEAF_DEEP: i32[] = [0x294b29, 0x324c24, 0x7c534d, 0x794a22, 0x1e4438];
const LEAF_MID: i32[] = [0x416a35, 0x527337, 0xb7767c, 0xb47731, 0x335e47];
const LEAF_SUN: i32[] = [0x638344, 0x7a954b, 0xe0a6a7, 0xd29f4d, 0x4e7755];
const lCx: i32[] = [];
const lCz: i32[] = [];
const lRad: i32[] = [];
const lIsPark: i32[] = [];
const lPond: i32[] = [];
const lRoofY: i32[] = [];
const lFam: i32[] = [];`,
      chunkHasWorkBlock: `
chunkWorkFlag = true;`,
      desiredAltitudeBlock: `
desiredY = Math.max(20.0, state.getNumber("workY", 24.0)) + CRUISE_CLEARANCE;`,
      stepChunkWorkBlock: `
const fxMidE: f64 = <f64>(activeCx * 16) + 8.0;
const fzMidE: f64 = <f64>(activeCz * 16) + 8.0;
const ba0: i32 = <i32>Math.floor((fxMidE - 64.0) / ART_CELL);
const bb0: i32 = <i32>Math.floor((fzMidE - 64.0) / ART_CELL);

// Cache overlapping lots (parks + eco-buildings) ONCE per tick
lCx.length = 0; lCz.length = 0; lRad.length = 0;
lIsPark.length = 0; lPond.length = 0; lRoofY.length = 0; lFam.length = 0;
for (let s: i32 = 0; s < 4; s++) {
  ${inlineEvalUrbanLot('ba0', 'bb0', 's')}
  if (!gLotValid) continue;
  const ddx: f64 = fxMidE - <f64>gLotCx;
  const ddz: f64 = fzMidE - <f64>gLotCz;
  const rr: f64 = <f64>gLotRadius + 16.0;
  if (ddx * ddx + ddz * ddz <= rr * rr) {
    lCx.push(gLotCx); lCz.push(gLotCz); lRad.push(gLotRadius);
    lIsPark.push(gLotIsPark ? 1 : 0);
    lPond.push(gLotPond ? 1 : 0);
    lRoofY.push(min<i32>(WORLD_H - 6, gLotBase + gLotHeight));
    lFam.push(gLotFamily);
  }
}

let treeCur: i32 = <i32>state.getNumber("treeCur", 0);
let ops: i32 = 0;
while (sub < 256 && ops < 16 && (qS.length / 5) < MAX_QS_ITEMS - 6 && (qM.length / 5) < MAX_QM_ITEMS - 8 && ((qS.length + qM.length) / 5) < 140) {
  const lx: i32 = sub & 15;
  const lz: i32 = sub >> 4;
  const wx: i32 = activeCx * 16 + lx;
  const wz: i32 = activeCz * 16 + lz;
  const fx: f64 = <f64>wx + 0.5;
  const fz: f64 = <f64>wz + 0.5;

  let thF: f64 = 12.0, smF: f64 = 12.0;
  ${inlineTerrainHeight('fx', 'fz', 'thF', 'smF')}
  const th: i32 = max<i32>(2, <i32>Math.round(thF));

  let inPark: bool = false;
  let inBuilding: bool = false;
  let wantTree: bool = false;
  let treeBaseY: i32 = th + 1;
  let treeSize: f64 = 1.2;
  let treeSpec: i32 = 0;
  let treeNeedle: bool = false;
  let addPlanterCurb: bool = false;

  // 1. Civic Park Plazas & Biophilic Rooftop Eco-Gardens
  for (let li: i32 = 0; li < lCx.length; li++) {
    const dx: f64 = fx - <f64>lCx[li];
    const dz: f64 = fz - <f64>lCz[li];
    const d: f64 = Math.sqrt(dx * dx + dz * dz);
    if (d > <f64>lRad[li] + 2.0) continue;
    if (lIsPark[li] != 0) {
      inPark = true;
      if (d <= <f64>lRad[li]) {
        state.setNumber("workY", <f64>(th + 1));
        if (lPond[li] != 0 && d < <f64>lRad[li] * 0.42) {
          const isRim: bool = d > <f64>lRad[li] * 0.34;
          ${pushS('wx', 'th + 1', 'wz', 'isRim ? C_WHITE : C_POND_WATER', 'isRim ? MAT_NORMAL : MAT_POND')}
        } else if (Math.abs(dx) < 1.2 || Math.abs(dz) < 1.2 || Math.abs(d - <f64>lRad[li] * 0.72) < 0.9) {
          ${pushS('wx', 'th + 1', 'wz', 'C_PAVING')}
        } else if (Math.abs(d - <f64>lRad[li] * 0.62) < 0.7 && Math.abs(Math.abs(dx) - Math.abs(dz)) < 0.8) {
          const gx0: i32 = wx * 8;
          const gy0: i32 = (th + 1) * 8;
          const gz0: i32 = wz * 8;
          for (let bx: i32 = 1; bx <= 6; bx++) {
            ${pushM('gx0 + bx', 'gy0 + 3', 'gz0 + 3', 'C_WOOD_BENCH')}
            ${pushM('gx0 + bx', 'gy0 + 3', 'gz0 + 4', 'C_WOOD_BENCH')}
            ${pushM('gx0 + bx', 'gy0 + 5', 'gz0 + 2', 'C_WOOD_BENCH')}
          }
          ${pushM('gx0 + 1', 'gy0 + 1', 'gz0 + 3', 'C_STEEL_DARK')}
          ${pushM('gx0 + 6', 'gy0 + 1', 'gz0 + 3', 'C_STEEL_DARK')}
          ${pushM('gx0 + 7', 'gy0 + 6', 'gz0 + 7', 'C_BOLLARD_GLOW', 'MAT_EMISSIVE')}
        }
      }
    } else {
      inBuilding = true;
      const fam: i32 = lFam[li];
      if ((fam == 0 || fam == 4 || fam == 5) && d < <f64>lRad[li] - 2.0 && ((wx * 7 + wz * 11) & 15) == 0 && gGets < MAX_GETS_TICK - 10) {
        const rY: i32 = lRoofY[li];
        const below = voxels.get([<f64>(((wx % WORLD_W) + WORLD_W) % WORLD_W), <f64>rY, <f64>(((wz % WORLD_L) + WORLD_L) % WORLD_L)]);
        gGets++;
        if (below.getNumber("block") != 0.0) {
          wantTree = true;
          treeBaseY = rY + 1;
          treeSize = 0.95;
          treeSpec = 1;
          treeNeedle = false;
        }
      }
    }
    break;
  }

  // 2. Avenue sidewalk street trees & 3. Natural hillside forests
  if (!wantTree && !inBuilding) {
    const a: i32 = <i32>Math.round((fx - 64.0) / ART_CELL);
    const b: i32 = <i32>Math.round((fz - 64.0) / ART_CELL);
    const aNS: f64 = Math.abs(fx - (<f64>a * ART_CELL + 64.0 + Math.sin((fz - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((a & 1) == 0 ? 1.0 : -1.0)));
    const aEW: f64 = Math.abs(fz - (<f64>b * ART_CELL + 64.0 + Math.sin((fx - 64.0) * (PI2 / ART_CELL)) * 5.0 * ((b & 1) == 0 ? 1.0 : -1.0)));
    const minArt: f64 = aNS < aEW ? aNS : aEW;
    const maxArt: f64 = aNS < aEW ? aEW : aNS;
    const sArt: f64 = aNS < aEW ? fz : fx;
    let dExpE: f64 = 999.0;
    ${inlineDistToExpressway('fx', 'fz', 'dExpE')}

    if (Math.abs(minArt - 9.0) < 0.55 && maxArt > 20.0 && (((<i32>Math.round(sArt) % 16) + 16) % 16) == 8 && dExpE > EXP_HW + 4.0) {
      wantTree = true;
      treeBaseY = <i32>Math.floor(Math.max(Math.max(smF + 1.5, thF + 0.8), <f64>(WATER + 3))) + 1;
      treeSize = 1.05;
      let hSp: f64 = 0.0;
      ${inlineHash('wx', 'wz', '162', 'hSp')}
      treeSpec = hSp < 0.16 ? 2 : 0;
      treeNeedle = false;
      addPlanterCurb = true;
    } else if (th >= WATER + 1 && (((wx % 6) + 6) % 6) == 2 && (((wz % 6) + 6) % 6) == 2 && minArt > ART_HW + 2.5 && dExpE > EXP_HW + 3.0) {
      let rT: f64 = 0.0, spH: f64 = 0.0, szH: f64 = 0.0, coniN: f64 = 0.0;
      let distD: i32 = 0;
      ${inlineDistrict('fx', 'fz', 'smF', 'distD')}
      ${inlineHash('wx / 6', 'wz / 6', '51', 'rT')}
      const dens: f64 = inPark ? 0.62 : distD == 0 ? 0.80 : distD == 1 ? 0.56 : distD == 2 ? 0.36 : 0.20;
      if (rT < dens) {
        ${inlineHash('wx', 'wz', '54', 'spH')}
        ${inlineHash('wx', 'wz', '55', 'szH')}
        ${inlinePNoise('fx', 'fz', '64.0', '53', 'coniN')}
        wantTree = true;
        treeBaseY = th + 1;
        treeNeedle = th > 28 || coniN > 0.66;
        treeSpec = treeNeedle ? 4 : spH < 0.08 ? 2 : spH < 0.14 ? 3 : spH < 0.56 ? 0 : 1;
        treeSize = 1.1 + szH * 0.85;
      }
    }
  }

  // Emit 0.125 m micro-voxel tree with resumable treeCur cursor
  if (wantTree) {
    state.setNumber("workY", <f64>treeBaseY);
    const gxC: i32 = wx * 8 + 4;
    const gy0: i32 = treeBaseY * 8;
    const gzC: i32 = wz * 8 + 4;
    const trunkH: i32 = max<i32>(10, <i32>Math.round(treeSize * (treeNeedle ? 18.0 : 13.0)));
    const rCrown: i32 = max<i32>(6, <i32>Math.round(treeSize * (treeNeedle ? 7.0 : 9.0)));
    const barkC: i32 = BARK_COLS[(((wx * 3 + wz * 5) % 3) + 3) % 3];
    const cDeep: i32 = LEAF_DEEP[treeSpec];
    const cMid: i32 = LEAF_MID[treeSpec];
    const cSun: i32 = LEAF_SUN[treeSpec];

    let treeDone: bool = true;
    while (treeCur < trunkH) {
      if ((qM.length / 5) >= MAX_QM_ITEMS - 10) { treeDone = false; break; }
      const thk: i32 = treeCur < trunkH / 2 ? 1 : 0;
      for (let ox: i32 = -thk; ox <= thk; ox++) {
        for (let oz: i32 = -thk; oz <= thk; oz++) {
          if (thk == 1 && abs<i32>(ox) == 1 && abs<i32>(oz) == 1) continue;
          ${pushM('gxC + ox', 'gy0 + treeCur', 'gzC + oz', 'barkC')}
        }
      }
      if (treeCur == 0) {
        ${pushM('gxC - 2', 'gy0', 'gzC', 'barkC')}
        ${pushM('gxC + 2', 'gy0', 'gzC', 'barkC')}
        ${pushM('gxC', 'gy0', 'gzC - 2', 'barkC')}
        ${pushM('gxC', 'gy0', 'gzC + 2', 'barkC')}
      }
      treeCur++;
    }

    if (treeDone) {
      const layers: i32 = treeNeedle ? rCrown * 2 : rCrown + 4;
      const crownBaseY: i32 = gy0 + (treeNeedle ? trunkH / 3 : (trunkH * 2) / 3);
      let ly: i32 = treeCur - trunkH;
      while (ly < layers) {
        if ((qM.length / 5) >= MAX_QM_ITEMS - 10) { treeDone = false; break; }
        const t: f64 = <f64>ly / Math.max(1.0, <f64>(layers - 1));
        const rad: f64 = treeNeedle
          ? <f64>rCrown * (1.0 - t * 0.88)
          : <f64>rCrown * Math.sin(Math.max(0.05, Math.min(0.98, t * 0.92 + 0.08)) * PI);
        const rInt: i32 = max<i32>(1, <i32>Math.round(rad));
        for (let ox: i32 = -rInt; ox <= rInt; ox += 2) {
          for (let oz: i32 = -rInt; oz <= rInt; oz += 2) {
            const d2: f64 = <f64>(ox * ox + oz * oz);
            const r2: f64 = rad * rad;
            if (d2 > r2 * 1.05) continue;
            if (ly > 0 && ly < layers - 2 && d2 < r2 * 0.35) continue;
            let jit: f64 = 0.0;
            ${inlineHash('wx * 13 + ox', 'wz * 17 + oz + ly * 7', '57', 'jit')}
            if (d2 > r2 * (0.72 + jit * 0.32)) continue;
            const lgt: f64 = t * 0.65 - <f64>(ox + oz) * 0.04 + (jit - 0.5) * 0.35;
            const lCol: i32 = lgt < 0.15 ? cDeep : lgt > 0.52 ? cSun : cMid;
            ${pushM('gxC + ox', 'crownBaseY + ly * 2', 'gzC + oz', 'lCol')}
            ${pushM('gxC + ox + 1', 'crownBaseY + ly * 2', 'gzC + oz', 'lCol')}
          }
        }
        ly++;
        treeCur = trunkH + ly;
      }
    }

    if (!treeDone) break;
    if (addPlanterCurb) {
      const gx0: i32 = wx * 8;
      const gz0: i32 = wz * 8;
      for (let e: i32 = 0; e < 8; e += 2) {
        ${pushM('gx0 + e', 'gy0', 'gz0', 'C_TITANIUM')}
        ${pushM('gx0 + e', 'gy0', 'gz0 + 7', 'C_TITANIUM')}
        ${pushM('gx0', 'gy0', 'gz0 + e', 'C_TITANIUM')}
        ${pushM('gx0 + 7', 'gy0', 'gz0 + e', 'C_TITANIUM')}
      }
    }
    treeCur = 0;
  }

  sub++;
  ops++;
}
state.setNumber("treeCur", <f64>treeCur);`,
    },
  );
}

export function buildSkyweaveControllerAS(role: SkyweaveDroneRoleId): string {
  let source: string;
  switch (role) {
    case 'terrain':
      source = buildTerrainScript();
      break;
    case 'road':
      source = buildRoadScript();
      break;
    case 'viaduct':
      source = buildViaductScript();
      break;
    case 'skytube':
      source = buildSkytubeScript();
      break;
    case 'building':
      source = buildBuildingScript();
      break;
    case 'ecology':
      source = buildEcologyScript();
      break;
  }

  const bytes = Buffer.byteLength(source, 'utf8');
  if (bytes >= 65536) {
    throw new Error(`Skyweave ${role} controller exceeds 64 KiB AssemblyScript limit (${bytes} bytes)`);
  }
  return source;
}

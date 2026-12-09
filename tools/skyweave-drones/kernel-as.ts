/**
 * Shared straight-line AssemblyScript kernel for the six Skyweave construction drones.
 *
 * Space compiles entity scripts inside `export function __tick(selfHandle, ctxHandle)`,
 * where AssemblyScript 0.28 forbids nested functions/closures. Every helper here therefore
 * emits zero-closure inline AssemblyScript plus a unified per-tick solid/micro write queue
 * (`qS` / `qM`) drained by a single shared overwrite-without-air commit loop at tick end.
 *
 * Guarantees across all six drones:
 *   - Deterministic torus-periodic world layout from ctx.world.getInfo().seed
 *     (editable SEED_OVERRIDE at top of script).
 *   - Full-world expanding-spiral patrol across all (width/16) x (length/16) chunks
 *     starting from the spawn chunk, looping forever (pass++).
 *   - Overwrites mismatched non-air blueprint voxels via paint / clearCell+set / clear+microSet;
 *     NEVER clears or overwrites voxels with air.
 *   - Clickable work_button toggles pause/resume; clickable scope_button toggles
 *     WORLD (16384x2048 torus) vs +/-28m server-hosting-safe patrol.
 */

export interface KernelPartsConfig {
  roleName: string;
  beamColor?: number;
  cruiseClearance: number;
  maxSubSteps: number;
  maxGetsPerTick?: number;
  maxCmdsPerTick?: number;
  maxQsItems?: number;
  maxQmItems?: number;
  batchIntervalTicks?: number;
  maxScanChunksPerTick?: number;
}

/** Inline 32-bit torus hash expression writing [0, 1) into `outVar`. Zero closures. */
export function inlineHash(ixExpr: string, izExpr: string, saltExpr: string, outVar: string): string {
  return `{let _h:i32=((${ixExpr})^SEED^0x517cc1b7)*0x85ebca6b;_h=(_h^(<i32>(<u32>_h>>>16))^(${izExpr}))*0xc2b2ae35;_h=(_h^(<i32>(<u32>_h>>>13))^(${saltExpr}))*0x27d4eb2f;_h=(_h^(<i32>(<u32>_h>>>15)))*0x85ebca6b;${outVar}=<f64>(<u32>(_h^(<i32>(<u32>_h>>>16))))/4294967296.0;}`;
}

/** Inline C2-smooth torus-periodic value noise writing [0, 1) into `outVar`. */
export function inlinePNoise(xExpr: string, zExpr: string, scaleExpr: string, saltExpr: string, outVar: string): string {
  return `{const _pnSc:f64=${scaleExpr};const _pnPx:i32=max<i32>(1,<i32>Math.round(WORLD_WF/_pnSc)),_pnPz:i32=max<i32>(1,<i32>Math.round(WORLD_LF/_pnSc));let _pnWx:f64=(${xExpr})-Math.floor((${xExpr})/WORLD_WF)*WORLD_WF;if(_pnWx<0.0)_pnWx+=WORLD_WF;let _pnWz:f64=(${zExpr})-Math.floor((${zExpr})/WORLD_LF)*WORLD_LF;if(_pnWz<0.0)_pnWz+=WORLD_LF;const _pnSx:f64=_pnWx/_pnSc,_pnSz:f64=_pnWz/_pnSc,_pnIx0:i32=<i32>Math.floor(_pnSx),_pnIz0:i32=<i32>Math.floor(_pnSz),_pnFx:f64=_pnSx-<f64>_pnIx0,_pnFz:f64=_pnSz-<f64>_pnIz0;const _pnU:f64=_pnFx*_pnFx*_pnFx*(_pnFx*(_pnFx*6.0-15.0)+10.0),_pnV:f64=_pnFz*_pnFz*_pnFz*(_pnFz*(_pnFz*6.0-15.0)+10.0);const _pnX0:i32=((_pnIx0%_pnPx)+_pnPx)%_pnPx,_pnX1:i32=((_pnIx0+1)%_pnPx+_pnPx)%_pnPx,_pnZ0:i32=((_pnIz0%_pnPz)+_pnPz)%_pnPz,_pnZ1:i32=((_pnIz0+1)%_pnPz+_pnPz)%_pnPz,_pnSl:i32=${saltExpr};let _pnCa:f64=0.0,_pnCb:f64=0.0,_pnCc:f64=0.0,_pnCd:f64=0.0;for(let _pnCi:i32=0;_pnCi<4;_pnCi++){const _pnCx:i32=(_pnCi&1)==0?_pnX0:_pnX1,_pnCz:i32=(_pnCi&2)==0?_pnZ0:_pnZ1;let _pnH:i32=(_pnCx^SEED^0x517cc1b7)*0x85ebca6b;_pnH=(_pnH^(<i32>(<u32>_pnH>>>16))^_pnCz)*0xc2b2ae35;_pnH=(_pnH^(<i32>(<u32>_pnH>>>13))^_pnSl)*0x27d4eb2f;_pnH=(_pnH^(<i32>(<u32>_pnH>>>15)))*0x85ebca6b;const _pnHv:f64=<f64>(<u32>(_pnH^(<i32>(<u32>_pnH>>>16))))/4294967296.0;if(_pnCi==0)_pnCa=_pnHv;else if(_pnCi==1)_pnCb=_pnHv;else if(_pnCi==2)_pnCc=_pnHv;else _pnCd=_pnHv;}${outVar}=(_pnCa+(_pnCb-_pnCa)*_pnU)*(1.0-_pnV)+(_pnCc+(_pnCd-_pnCc)*_pnU)*_pnV;}`;
}

/**
 * Inline Skyweave terrain height evaluator (single batched noise loop for ultra-compact code).
 * Writes f64 height into `outH` and smooth macro ground into `outSmooth`.
 */
export function inlineTerrainHeight(
  xExpr: string,
  zExpr: string,
  outH: string,
  outSmooth = '_ignSm',
  includeRiversAndPlateau = true,
): string {
  const nPasses = includeRiversAndPlateau ? 13 : 9;
  return `{const _tx:f64=${xExpr},_tz:f64=${zExpr};let _wx:f64=_tx,_wz:f64=_tz,_macro:f64=0.0,_hill:f64=0.0,_ridge:f64=0.0,_mound:f64=0.0,_baseN:f64=0.0,_det:f64=0.0,_terrAmt:f64=0.0,_lk:f64=0.5,_rxn:f64=0.5,_rzn:f64=0.5,_rv:f64=0.0;for(let _p:i32=0;_p<${nPasses};_p++){let _qx:f64=_tx,_qz:f64=_tz,_sc:f64=512.0,_sl:i32=3;if(_p==1){_qx=_tx+97.0;_qz=_tz-41.0;_sl=5;}else if(_p==2){_qx=_wx;_qz=_wz;_sc=1024.0;_sl=7;}else if(_p==3){_qx=_wx;_qz=_wz;_sc=512.0;_sl=8;}else if(_p==4){_qx=_wx;_qz=_wz;_sc=256.0;_sl=11;}else if(_p==5){_qx=_wx;_qz=_wz;_sc=128.0;_sl=13;}else if(_p==6){_sc=256.0;_sl=19;}else if(_p==7){_sc=32.0;_sl=17;}else if(_p==8){_sc=128.0;_sl=23;}else if(_p==9){_qx=_tx+120.0;_qz=_tz-80.0;_sc=512.0;_sl=47;}else if(_p==10){_sc=256.0;_sl=43;}else if(_p==11){_qx=_tx-110.0;_qz=_tz+70.0;_sc=256.0;_sl=44;}else if(_p==12){_qx=_tx+(_rxn-0.5)*190.0;_qz=_tz+(_rzn-0.5)*190.0;_sc=1024.0;_sl=41;}let _nv:f64=0.0;${inlinePNoise('_qx', '_qz', '_sc', '_sl', '_nv')}if(_p==0)_wx=_tx+(_nv-0.5)*140.0;else if(_p==1)_wz=_tz+(_nv-0.5)*140.0;else if(_p==2)_macro=_nv*0.65;else if(_p==3){_macro+=_nv*0.35;const _ht:f64=Math.max(0.0,Math.min(1.0,(_macro-0.40)/0.22));_hill=_ht*_ht*(3.0-2.0*_ht);}else if(_p==4)_ridge=Math.max(0.0,Math.min(1.0,1.0-Math.abs(_nv*2.0-1.0)*2.5));else if(_p==5)_mound=_nv;else if(_p==6)_baseN=_nv;else if(_p==7)_det=_nv;else if(_p==8)_terrAmt=_nv;else if(_p==9)_lk=_nv;else if(_p==10)_rxn=_nv;else if(_p==11)_rzn=_nv;else _rv=_nv;}const _smOut:f64=11.5+_hill*22.0+(_baseN-0.5)*5.0;${outSmooth !== '_ignSm' ? `${outSmooth}=_smOut;` : ''}const _mt:f64=Math.max(0.0,Math.min(1.0,(_mound-0.42)/0.32)),_ms:f64=_mt*_mt*(3.0-2.0*_mt),_lt:f64=Math.max(0.0,Math.min(1.0,(_mound-0.55)/0.22)),_ls:f64=_lt*_lt*(3.0-2.0*_lt);let _hh:f64=11.5+(_baseN-0.5)*7.0+_hill*(_ridge*Math.sqrt(_ridge)*42.0+_ms*16.0+(_det-0.5)*6.0)+(1.0-_hill)*_ls*5.5;if(_hh>21.0){const _baseS:f64=Math.floor(_hh/6.5)*6.5,_ft:f64=Math.max(0.0,Math.min(1.0,((_hh-_baseS)/6.5-0.5)/0.32)),_terr:f64=_baseS+_ft*_ft*(3.0-2.0*_ft)*6.5,_at:f64=Math.max(0.0,Math.min(1.0,(_hh-21.0)/14.0)),_amt:f64=_at*_at*(3.0-2.0*_at)*Math.max(0.0,Math.min(1.0,_terrAmt*2.1-0.65));_hh+=(_terr-_hh)*_amt;}${includeRiversAndPlateau ? `const _ei:i32=<i32>Math.round(_tx/EXP_CELL),_ej:i32=<i32>Math.round(_tz/EXP_CELL),_dxP:f64=_tx-<f64>_ei*EXP_CELL,_dzP:f64=_tz-<f64>_ej*EXP_CELL,_dP:f64=Math.sqrt(_dxP*_dxP+_dzP*_dzP);if(_dP<168.0){const _pt:f64=Math.max(0.0,Math.min(1.0,(168.0-_dP)/72.0)),_plat:f64=Math.round(Math.max(<f64>(WATER+3),Math.min(36.0,_smOut)));_hh+=(_plat-_hh)*(_pt*_pt*(3.0-2.0*_pt));}const _lkt:f64=Math.max(0.0,Math.min(1.0,(0.23-_lk)/0.06)),_lkh:f64=Math.max(0.0,Math.min(1.0,(24.0-_hh)/10.0));_hh-=(_lkt*_lkt*(3.0-2.0*_lkt))*(_lkh*_lkh*(3.0-2.0*_lkh))*14.0;const _distR:f64=Math.abs(_rv-0.5)*1600.0,_rw:f64=13.5,_bank:f64=20.0+Math.max(0.0,_hh-18.0)*1.1;if(_distR<_rw){const _ru:f64=_distR/_rw;_hh=Math.min(_hh,<f64>WATER-1.2-3.2*(1.0-_ru*_ru));}else if(_distR<_rw+_bank){const _bt:f64=Math.max(0.0,Math.min(1.0,(_distR-_rw)/_bank)),_bs:f64=_bt*_bt*(3.0-2.0*_bt);_hh=Math.min(_hh,<f64>WATER+0.7+(_hh-(<f64>WATER+0.7))*_bs);}` : ''}${outH}=Math.max(2.0,Math.min(<f64>(WORLD_H-40),_hh));}`;
}

/** Inline fast distance to nearest expressway or cloverleaf/slip ramp into `outDist`. */
export function inlineDistToExpressway(xExpr: string, zExpr: string, outDist: string): string {
  return `{const _ex:f64=${xExpr},_ez:f64=${zExpr},_ei:i32=<i32>Math.round(_ex/EXP_CELL),_ej:i32=<i32>Math.round(_ez/EXP_CELL),_ewZ:f64=<f64>_ej*EXP_CELL+Math.sin(_ex*(PI2/EXP_CELL))*16.0*((_ej&1)==0?1.0:-1.0);let _best:f64=Math.abs(_ez-_ewZ);const _segJ:i32=<i32>Math.floor(_ez/EXP_CELL),_nxC:i32=max<i32>(1,WORLD_W/512),_nzC:i32=max<i32>(1,WORLD_L/512),_wi:i32=((_ei%_nxC)+_nxC)%_nxC;let _hSeg:f64=0.0,_hN:f64=0.0,_hS:f64=0.0;${inlineHash('_wi', '((_segJ%_nzC)+_nzC)%_nzC', '103', '_hSeg')}${inlineHash('_wi', '(((_ej-1)%_nzC)+_nzC)%_nzC', '103', '_hN')}${inlineHash('_wi', '((_ej%_nzC)+_nzC)%_nzC', '103', '_hS')}const _hasSeg:bool=_wi==0||_hSeg<0.72,_hasN:bool=_wi==0||_hN<0.72,_hasS:bool=_wi==0||_hS<0.72;if(_hasSeg){const _nsX:f64=<f64>_ei*EXP_CELL+Math.sin(_ez*(PI2/EXP_CELL))*16.0*((_ei&1)==0?1.0:-1.0);const _dNS:f64=Math.abs(_ex-_nsX);if(_dNS<_best)_best=_dNS;}if(_hasN||_hasS){const _dxN:f64=_ex-<f64>_ei*EXP_CELL,_dzN:f64=_ez-<f64>_ej*EXP_CELL;if(Math.abs(_dxN)<88.0&&Math.abs(_dzN)<88.0){for(let _q:i32=0;_q<4;_q++){const _sx:f64=(_q&1)==0?1.0:-1.0,_sz:f64=(_q&2)==0?1.0:-1.0;if((_sz<0.0&&!_hasN)||(_sz>0.0&&!_hasS))continue;const _lx:f64=_dxN-_sx*34.0,_lz:f64=_dzN-_sz*34.0,_dl:f64=Math.abs(Math.sqrt(_lx*_lx+_lz*_lz)-26.0);if(_dl<_best)_best=_dl;if(_dxN*_sx>=8.0&&_dzN*_sz>=8.0){const _ox:f64=_dxN-_sx*76.0,_oz:f64=_dzN-_sz*76.0,_ds:f64=Math.abs(Math.sqrt(_ox*_ox+_oz*_oz)-68.0);if(_ds<_best)_best=_ds;}}}}${outDist}=_best;}`;
}

/** Inline distance to nearest 128 m shifted avenue into `outDist`. */
export function inlineDistToAvenue(xExpr: string, zExpr: string, outDist: string): string {
  return `{const _ax:f64=${xExpr},_az:f64=${zExpr},_a:i32=<i32>Math.round((_ax-64.0)/ART_CELL),_b:i32=<i32>Math.round((_az-64.0)/ART_CELL),_nsX:f64=<f64>_a*ART_CELL+64.0+Math.sin((_az-64.0)*(PI2/ART_CELL))*5.0*((_a&1)==0?1.0:-1.0),_ewZ:f64=<f64>_b*ART_CELL+64.0+Math.sin((_ax-64.0)*(PI2/ART_CELL))*5.0*((_b&1)==0?1.0:-1.0),_dNS:f64=Math.abs(_ax-_nsX),_dEW:f64=Math.abs(_az-_ewZ);${outDist}=_dNS<_dEW?_dNS:_dEW;}`;
}

/** Inline district classifier (0=forest, 1=garden, 2=eco-residential, 3=downtown) into `outDist`. */
export function inlineDistrict(xExpr: string, zExpr: string, smoothHExpr: string, outDist: string): string {
  return `{let _da:f64=0.0,_db:f64=0.0;${inlinePNoise(`(${xExpr})+210.0`, `(${zExpr})-90.0`, '1024.0', '61', '_da')}${inlinePNoise(xExpr, zExpr, '512.0', '62', '_db')}const _ht:f64=Math.max(0.0,Math.min(1.0,((${smoothHExpr})-28.0)/22.0)),_v:f64=_da*0.65+_db*0.35-(_ht*_ht*(3.0-2.0*_ht))*0.22;${outDist}=_v>0.54?3:_v>0.44?2:_v>0.35?1:0;}`;
}

/** Inline urban lot classifier for block (baExpr, bbExpr) and slotExpr in 0..3. */
export function inlineEvalUrbanLot(baExpr: string, bbExpr: string, slotExpr: string): string {
  return `{gLotValid=false;const _ba:i32=${baExpr},_bb:i32=${bbExpr},_sl:i32=${slotExpr},_nbx:i32=max<i32>(1,WORLD_W/128),_nbz:i32=max<i32>(1,WORLD_L/128),_wba:i32=((_ba%_nbx)+_nbx)%_nbx,_wbb:i32=((_bb%_nbz)+_nbz)%_nbz;let _hBig:f64=0.0;${inlineHash('_wba', '_wbb', '231', '_hBig')}const _big:bool=_hBig<0.24;if(!_big||_sl==0){const _ox:f64=_big?0.0:((_sl&1)==0?-28.0:28.0),_oz:f64=_big?0.0:((_sl&2)==0?-28.0:28.0),_maxR:f64=_big?20.0:14.0,_lcx:i32=_ba*128+128+<i32>_ox,_lcz:i32=_bb*128+128+<i32>_oz,_fcx:f64=<f64>_lcx,_fcz:f64=<f64>_lcz;let _baseF:f64=0.0,_smF:f64=0.0;${inlineTerrainHeight('_fcx', '_fcz', '_baseF', '_smF')}const _baseI:i32=max<i32>(2,<i32>Math.round(_baseF));if(_baseI>=WATER+2){let _dExp:f64=999.0,_dArt:f64=999.0;${inlineDistToExpressway('_fcx', '_fcz', '_dExp')}${inlineDistToAvenue('_fcx', '_fcz', '_dArt')}const _radF:f64=Math.min(_maxR,Math.min(_dExp-14.0,_dArt-13.0));if(_radF>=7.0){let _distI:i32=0;${inlineDistrict('_fcx', '_fcz', '_smF', '_distI')}let _r0:f64=0.0,_r1:f64=0.0,_r2:f64=0.0,_r3:f64=0.0,_r4:f64=0.0;${inlineHash('_wba*7+_sl', '_wbb*5-_sl', '240', '_r0')}${inlineHash('_wba*7+_sl', '_wbb*5-_sl', '241', '_r1')}${inlineHash('_wba*7+_sl', '_wbb*5-_sl', '242', '_r2')}${inlineHash('_wba*7+_sl', '_wbb*5-_sl', '243', '_r3')}${inlineHash('_wba*7+_sl', '_wbb*5-_sl', '249', '_r4')}gLotCx=_lcx;gLotCz=_lcz;gLotBase=_baseI;gLotRadius=<i32>Math.floor(_radF);gLotDistrict=_distI;gLotPal=(<i32>Math.floor(_r4*5.0))%5;let _ceilY:i32=WORLD_H-16;for(let _ti:i32=0;_ti<2;_ti++){let _tzC:f64=0.25*_fcx+(_ti==0?220.0:1244.0)+Math.sin(_fcx*(PI2/2048.0)+(_ti==0?0.0:1.9))*44.0;_tzC-=Math.floor(_tzC/WORLD_LF)*WORLD_LF;let _dtz:f64=(_fcz-_tzC)+WORLD_LF*0.5;_dtz=_dtz-Math.floor(_dtz/WORLD_LF)*WORLD_LF-WORLD_LF*0.5;if(Math.abs(_dtz)<15.0){const _cT:i32=<i32>Math.floor(72.0+Math.sin(_fcx*(PI2/1024.0)+(_ti==0?0.0:2.1))*9.0-TUBE_R-6.0);if(_cT<_ceilY)_ceilY=_cT;}let _mzC:f64=-0.25*_fcx+(_ti==0?560.0:1584.0)+Math.sin(_fcx*(PI2/2048.0)+(_ti==0?0.7:2.8))*34.0;_mzC-=Math.floor(_mzC/WORLD_LF)*WORLD_LF;let _dmz:f64=(_fcz-_mzC)+WORLD_LF*0.5;_dmz=_dmz-Math.floor(_dmz/WORLD_LF)*WORLD_LF-WORLD_LF*0.5;if(Math.abs(_dmz)<11.0){const _cM:i32=<i32>Math.floor(50.0+Math.sin(_fcx*(PI2/1024.0)+(_ti==0?0.0:1.4))*5.0-6.0);if(_cM<_ceilY)_ceilY=_cM;}}const _parkChance:f64=_distI==0?0.70:_distI==1?0.28:_distI==2?0.12:0.06,_ceilLim:i32=min<i32>(_ceilY,178)-_baseI;if(_r0<_parkChance||_ceilLim<9){gLotValid=true;gLotIsPark=true;gLotPond=_distI>0&&_r1<0.55&&gLotRadius>=11;gLotHeight=0;}else{let _fam:i32=0;if(_big)_fam=_distI>=3?(_r2<0.52?2:4):_distI==2?(_r2<0.50?0:3):3;else if(_distI==3)_fam=_r2<0.30?1:_r2<0.62?2:_r2<0.82?4:0;else if(_distI==2)_fam=_r2<0.48?0:_r2<0.72?1:_r2<0.88?3:5;else if(_distI==1)_fam=_r2<0.42?5:_r2<0.76?0:3;else _fam=5;const _hF:f64=_fam==0?20.0+_r3*22.0:_fam==1?44.0+_r3*36.0:_fam==2?58.0+_r3*52.0:_fam==3?11.0+_r3*4.0:_fam==4?48.0+_r3*34.0:8.0+_r3*4.0;let _hi:i32=<i32>Math.round(Math.min(_hF,<f64>_ceilLim));if((_fam==1||_fam==2||_fam==4)&&_hi<28)_fam=_hi>=14?0:5;if(_fam==0)gLotRadius=min<i32>(gLotRadius,13);if(_fam==1||_fam==2)gLotRadius=min<i32>(gLotRadius,12);if(_fam==4)gLotRadius=min<i32>(gLotRadius,14);if(_fam==5)gLotRadius=min<i32>(gLotRadius,11);gLotValid=true;gLotIsPark=false;gLotFamily=_fam;gLotHeight=max<i32>(7,_hi);gLotHolo=(_fam==1||_fam==2)&&_r1<0.55;gLotPond=false;}}}}}`;
}

export function assembleSkyweaveDroneScript(
  cfg: KernelPartsConfig,
  parts: {
    constants?: string;
    chunkHasWorkBlock: string; // sets `chunkWorkFlag: bool` for `(activeCx, activeCz)`
    desiredAltitudeBlock: string; // sets `desiredY: f64` for `(nx, nz, activeCx, activeCz)`
    stepChunkWorkBlock: string; // reads/updates `sub: i32`, pushes to `qS` / `qM`
  },
): string {
  const maxGets = cfg.maxGetsPerTick ?? 216;
  const maxCmds = cfg.maxCmdsPerTick ?? 188;
  const maxQs = cfg.maxQsItems ?? 176;
  const maxQm = cfg.maxQmItems ?? 180;
  const batchInterval = cfg.batchIntervalTicks ?? 12;
  const maxScan = cfg.maxScanChunksPerTick ?? 32;

  return `// @space-initial-memory-pages: 16
// Skyweave Autonomous Construction Fleet — ${cfg.roleName} Drone
// Full-world continuous patrol, construction, and repair (overwrites mismatched blocks; NEVER overwrites with air).
// Set SEED_OVERRIDE to a non-zero integer to override the world seed automatically read via ctx.world.getInfo().
const SEED_OVERRIDE: i32 = 0;
// 0 = full-world torus patrol (16384x2048); 1 = +/-28m server-hosting safe zone around spawn.
const DEFAULT_HOSTING_SCOPE: i32 = 0;
// World-edit batch cadence in 20 Hz ticks (12 = 0.6s => ~1.67 remeshes/s, ~330 voxels/s per drone).
// Flight stays smooth at 20 Hz; voxel writes commit in packed <=224-mutation bursts that coalesce
// cleanly inside WorldEditPersistence (150ms window, up to 1024 mutations/batch).
const BATCH_INTERVAL_TICKS: i32 = ${batchInterval};

const ROLE_NAME: string = "${cfg.roleName}";
const CRUISE_CLEARANCE: f64 = ${cfg.cruiseClearance.toFixed(1)};
const CHUNK_WORK_STEPS: i32 = ${cfg.maxSubSteps};
const MAX_GETS_TICK: i32 = ${maxGets};
const MAX_CMDS_TICK: i32 = ${maxCmds};
const MAX_QS_ITEMS: i32 = ${maxQs};
const MAX_QM_ITEMS: i32 = ${maxQm};
const MAX_SCAN_CHUNKS: i32 = ${maxScan};

const WATER: i32 = 8;
const LEVEL_GAP: i32 = 9;
const EXP_CELL: f64 = 512.0;
const EXP_HW: f64 = 10.0;
const RAMP_HW: f64 = 3.5;
const ART_CELL: f64 = 128.0;
const ART_HW: f64 = 10.0;
const ART_ROAD: f64 = 7.0;
const TUBE_R: f64 = 6.0;
const PI2: f64 = 6.283185307179586;
const PI: f64 = 3.141592653589793;
const MAT_NORMAL: i32 = 0;
const MAT_EMISSIVE: i32 = 1;
${parts.constants ?? ''}

const state = self.state;
const voxels = ctx.world.voxels;
const microVoxels = ctx.world.microVoxels;
const commands = ctx.commands;
const now: f64 = ctx.time;
const dt: f64 = Math.min(0.1, Math.max(0.01, ctx.deltaTime));
const pos: f64[] = ctx.position;
const rot: f64[] = ctx.rotation;

const worldInfo = ctx.world.getInfo();
const WORLD_W: i32 = max<i32>(64, <i32>Math.round(worldInfo.getNumber("width", 16384)));
const WORLD_L: i32 = max<i32>(64, <i32>Math.round(worldInfo.getNumber("length", 2048)));
const WORLD_H: i32 = max<i32>(64, <i32>Math.round(worldInfo.getNumber("height", 256)));
const WORLD_WF: f64 = <f64>WORLD_W;
const WORLD_LF: f64 = <f64>WORLD_L;
const CHUNKS_X: i32 = WORLD_W >> 4;
const CHUNKS_Z: i32 = WORLD_L >> 4;
const TOTAL_CHUNKS: i32 = CHUNKS_X * CHUNKS_Z;
const SEED: i32 = SEED_OVERRIDE != 0 ? SEED_OVERRIDE : <i32>Math.floor(worldInfo.getNumber("seed", 42));

if (!state.getBoolean("init")) {
  state.setBoolean("init", true);
  state.setNumber("homeCx", Math.floor(pos[0] / 16.0));
  state.setNumber("homeCz", Math.floor(pos[2] / 16.0));
  state.setNumber("homeX", pos[0]);
  state.setNumber("homeZ", pos[2]);
  state.setNumber("cIdx", 0);
  state.setNumber("sub", 0);
  state.setNumber("pass", 1);
  state.setNumber("batchCd", 0);
  state.setBoolean("hostingOnly", DEFAULT_HOSTING_SCOPE != 0);
  state.setBoolean("paused", false);
  state.setString("status", ROLE_NAME + " READY (SEED " + SEED.toString() + ")");
}

let paused: bool = state.getBoolean("paused");
let hostingOnly: bool = state.getBoolean("hostingOnly");
if (!ctx.clickedBlock.isNull) {
  const nid: string = ctx.clickedBlock.getString("nodeId");
  if (nid == "work_button") {
    paused = !paused;
    state.setBoolean("paused", paused);
    ctx.log(ROLE_NAME + (paused ? ": paused" : ": resumed"));
  } else if (nid == "scope_button") {
    hostingOnly = !hostingOnly;
    state.setBoolean("hostingOnly", hostingOnly);
    state.setNumber("cIdx", 0);
    state.setNumber("sub", 0);
    ctx.log(ROLE_NAME + (hostingOnly ? ": switched to +/-28m hosting patrol" : ": switched to full-world torus patrol"));
  }
}

let gGets: i32 = 0;
let gCmds: i32 = 0;
let gWrites: i32 = 0;
const pendArr: string[] = [];
const cellBuf: f64[] = [0.0, 0.0, 0.0];
const offBuf: f64[] = [0.0, 0.0, 0.0];
const optBuf: Value = Value.object();

// Shared urban lot scratch variables (populated by inlineEvalUrbanLot when needed)
let gLotValid: bool = false;
let gLotIsPark: bool = false;
let gLotCx: i32 = 0;
let gLotCz: i32 = 0;
let gLotBase: i32 = 0;
let gLotRadius: i32 = 0;
let gLotHeight: i32 = 0;
let gLotFamily: i32 = 0;
let gLotPal: i32 = 0;
let gLotHolo: bool = false;
let gLotPond: bool = false;
let gLotDistrict: i32 = 0;

// 1. Resolve any previous-tick solid voxels.set blocked by micro-voxels -> atomic clearCell + set (never leaves air)
const prevPend: string = state.getString("pendSet");
if (prevPend.length > 0) {
  const entries: string[] = prevPend.split(";");
  for (let pi: i32 = 0; pi < entries.length; pi++) {
    if (gCmds >= MAX_CMDS_TICK - 4) break;
    const parts: string[] = entries[pi].split(",");
    if (parts.length != 6) continue;
    const res = commands.result(parts[5]);
    if (res.isNull) continue;
    if (!res.getBoolean("ok") && res.getString("reason") == "occupied") {
      cellBuf[0] = <f64>I32.parseInt(parts[0]);
      cellBuf[1] = <f64>I32.parseInt(parts[1]);
      cellBuf[2] = <f64>I32.parseInt(parts[2]);
      optBuf.setNumber("color", <f64>I32.parseInt(parts[3])).setNumber("materialId", <f64>I32.parseInt(parts[4]));
      voxels.clearCell(cellBuf);
      voxels.set(cellBuf, optBuf);
      gCmds += 2;
      gWrites++;
    }
  }
  state.setString("pendSet", "");
}

// 2. Full-world expanding-spiral torus patrol scheduler (131,072 chunks, loops pass++ forever)
const homeCx: i32 = <i32>state.getNumber("homeCx");
const homeCz: i32 = <i32>state.getNumber("homeCz");
const homeX: f64 = state.getNumber("homeX");
const homeZ: f64 = state.getNumber("homeZ");
const cycleLen: i32 = hostingOnly ? 9 : TOTAL_CHUNKS;

let cIdx: i32 = <i32>state.getNumber("cIdx");
let sub: i32 = <i32>state.getNumber("sub");
let pass: i32 = <i32>state.getNumber("pass", 1);
if (cIdx >= cycleLen) {
  cIdx = 0;
  sub = 0;
  pass++;
}

const hdxArr: i32[] = [0, 1, 1, 0, -1, -1, -1, 0, 1];
const hdzArr: i32[] = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const halfZ: i32 = CHUNKS_Z >> 1;
const halfX: i32 = CHUNKS_X >> 1;
const maxRing: i32 = min<i32>(halfX - 1, halfZ - 1);
const sqSide: i32 = maxRing * 2 + 1;
const sqTotal: i32 = sqSide * sqSide;

let scanned: i32 = 0;
let activeCx: i32 = 0;
let activeCz: i32 = 0;
let foundWork: bool = false;
while (scanned < MAX_SCAN_CHUNKS) {
  let dcx: i32 = 0;
  let dcz: i32 = 0;
  if (hostingOnly) {
    const hk: i32 = ((cIdx % 9) + 9) % 9;
    dcx = hdxArr[hk];
    dcz = hdzArr[hk];
  } else if (cIdx == 0) {
    dcx = 0;
    dcz = 0;
  } else if (cIdx < sqTotal) {
    const rRing: i32 = <i32>Math.floor((Math.sqrt(<f64>cIdx) + 1.0) * 0.5);
    const prevEnd: i32 = (2 * rRing - 1) * (2 * rRing - 1);
    const off: i32 = cIdx - prevEnd;
    const seg: i32 = 2 * rRing;
    if (off < seg) { dcx = -rRing + off; dcz = -rRing; }
    else if (off < seg * 2) { dcx = rRing; dcz = -rRing + (off - seg); }
    else if (off < seg * 3) { dcx = rRing - (off - seg * 2); dcz = rRing; }
    else { dcx = -rRing; dcz = rRing - (off - seg * 3); }
  } else if (cIdx < sqTotal + sqSide) {
    dcx = -maxRing + (cIdx - sqTotal);
    dcz = -halfZ;
  } else {
    const rem: i32 = cIdx - (sqTotal + sqSide);
    const colIdx: i32 = rem / CHUNKS_Z;
    const rowInCol: i32 = rem - colIdx * CHUNKS_Z;
    dcz = (colIdx & 1) == 0 ? (-halfZ + rowInCol) : (halfZ - 1 - rowInCol);
    const xStep: i32 = maxRing + 1 + (colIdx >> 1);
    dcx = xStep < halfX ? ((colIdx & 1) == 0 ? xStep : -xStep) : -halfX;
  }

  activeCx = ((homeCx + dcx) % CHUNKS_X + CHUNKS_X) % CHUNKS_X;
  activeCz = ((homeCz + dcz) % CHUNKS_Z + CHUNKS_Z) % CHUNKS_Z;

  let chunkWorkFlag: bool = false;
  ${parts.chunkHasWorkBlock}
  if (chunkWorkFlag) {
    foundWork = true;
    break;
  }
  cIdx++;
  sub = 0;
  scanned++;
  if (cIdx >= cycleLen) {
    cIdx = 0;
    pass++;
    break;
  }
}

// 3. Smooth torus-aware 3D drone flight toward active chunk
const targetWorldX: f64 = <f64>(activeCx * 16) + 8.0;
const targetWorldZ: f64 = <f64>(activeCz * 16) + 8.0;
let dx: f64 = (targetWorldX - pos[0]) + WORLD_WF * 0.5;
dx = dx - Math.floor(dx / WORLD_WF) * WORLD_WF - WORLD_WF * 0.5;
let dz: f64 = (targetWorldZ - pos[2]) + WORLD_LF * 0.5;
dz = dz - Math.floor(dz / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;

if (hostingOnly) {
  const txCl: f64 = Math.max(homeX - 26.0, Math.min(homeX + 26.0, pos[0] + dx));
  const tzCl: f64 = Math.max(homeZ - 26.0, Math.min(homeZ + 26.0, pos[2] + dz));
  dx = txCl - pos[0];
  dz = tzCl - pos[2];
}

const dist: f64 = Math.sqrt(dx * dx + dz * dz);
const cruiseSpeed: f64 = foundWork ? 28.0 : 40.0;
const stepDist: f64 = paused ? 0.0 : Math.min(dist, cruiseSpeed * dt);
const nx: f64 = pos[0] + (dist > 0.05 ? (dx / dist) * stepDist : 0.0);
const nz: f64 = pos[2] + (dist > 0.05 ? (dz / dist) * stepDist : 0.0);

let desiredY: f64 = 48.0;
${parts.desiredAltitudeBlock}
desiredY = Math.max(12.0, Math.min(<f64>(WORLD_H - 12), desiredY + Math.sin(now * 1.6) * 0.14));
const ny: f64 = pos[1] + Math.max(-dt * 26.0, Math.min(dt * 26.0, desiredY - pos[1]));

let heading: f64 = rot[1];
if (dist > 0.35 && !paused) heading = Math.atan2(-dx, -dz);
const pitch: f64 = paused || dist < 1.5 ? 0.0 : -Math.min(0.18, dist * 0.02);

self.setLocalPosition([nx, ny, nz]);
self.setLocalEuler([pitch, heading, 0.0]);
gCmds += 2;

// 4. Role-specific voxel queue generation (non-air voxels only!)
// Burst-batch cadence: flight stays 20 Hz, while world voxel mutations commit in packed
// single-tick bursts every BATCH_INTERVAL_TICKS ticks so each burst maps to 1 chunk remesh
// and 1 <=256-mutation WorldEditPersistence HTTP batch (well inside 120 req/min rate limit).
const qS: i32[] = []; // packed [x, y, z, color, mat]
const qM: i32[] = []; // packed [gx, gy, gz, color, mat]
let batchCd: i32 = <i32>state.getNumber("batchCd", 0);
if (batchCd > 0) batchCd--;

if (!paused && foundWork && dist < 20.0 && batchCd == 0) {
  ${parts.stepChunkWorkBlock}
  if (sub >= CHUNK_WORK_STEPS) {
    cIdx++;
    sub = 0;
    if (cIdx >= cycleLen) {
      cIdx = 0;
      pass++;
    }
  }
}

// 5. Unified Overwrite-Without-Air Commit Loop (solid 1 m queue)
for (let qi: i32 = 0; qi < qS.length; qi += 5) {
  if (gGets >= MAX_GETS_TICK || gCmds >= MAX_CMDS_TICK - 2) break;
  const rx: i32 = qS[qi];
  const ry: i32 = qS[qi + 1];
  const rz: i32 = qS[qi + 2];
  const rCol: i32 = qS[qi + 3];
  const rMat: i32 = qS[qi + 4];
  if (ry < 0 || ry >= WORLD_H) continue;
  const wx: i32 = ((rx % WORLD_W) + WORLD_W) % WORLD_W;
  const wz: i32 = ((rz % WORLD_L) + WORLD_L) % WORLD_L;
  if (hostingOnly) {
    let hdx: f64 = (<f64>wx - homeX) + WORLD_WF * 0.5;
    hdx = hdx - Math.floor(hdx / WORLD_WF) * WORLD_WF - WORLD_WF * 0.5;
    let hdz: f64 = (<f64>wz - homeZ) + WORLD_LF * 0.5;
    hdz = hdz - Math.floor(hdz / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
    if (Math.abs(hdx) > 30.0 || Math.abs(hdz) > 30.0) continue;
  }
  cellBuf[0] = <f64>wx;
  cellBuf[1] = <f64>ry;
  cellBuf[2] = <f64>wz;
  const curS = voxels.get(cellBuf);
  gGets++;
  if (curS.getNumber("block") != 0.0) {
    if (<i32>curS.getNumber("color") == rCol && <i32>curS.getNumber("materialId") == rMat) continue;
    optBuf.setNumber("color", <f64>rCol).setNumber("materialId", <f64>rMat);
    voxels.paint(cellBuf, optBuf);
    gCmds++;
    gWrites++;
  } else {
    optBuf.setNumber("color", <f64>rCol).setNumber("materialId", <f64>rMat);
    const setRes = voxels.set(cellBuf, optBuf);
    gCmds++;
    gWrites++;
    if (setRes.getBoolean("ok")) {
      const cid: string = setRes.getString("commandId");
      if (cid.length > 0) {
        pendArr.push(wx.toString() + "," + ry.toString() + "," + wz.toString() + "," + rCol.toString() + "," + rMat.toString() + "," + cid);
      }
    }
  }
}

// 6. Unified Overwrite-Without-Air Commit Loop (0.125 m micro-voxel queue with parent-cell read caching)
let lastStdX: i32 = -999999;
let lastStdY: i32 = -999999;
let lastStdZ: i32 = -999999;
let lastStdMode: i32 = 0; // 1 = safe micro, 2 = parent 1m block just cleared
for (let mi: i32 = 0; mi < qM.length; mi += 5) {
  if (gGets >= MAX_GETS_TICK - 1 || gCmds >= MAX_CMDS_TICK - 2) break;
  const gx: i32 = qM[mi];
  const gy: i32 = qM[mi + 1];
  const gz: i32 = qM[mi + 2];
  const mCol: i32 = qM[mi + 3];
  const mMat: i32 = qM[mi + 4];
  if (gy < 0 || gy >= WORLD_H * 8) continue;
  const cxM: i32 = (((gx >> 3) % WORLD_W) + WORLD_W) % WORLD_W;
  const cyM: i32 = gy >> 3;
  const czM: i32 = (((gz >> 3) % WORLD_L) + WORLD_L) % WORLD_L;
  if (hostingOnly) {
    let hdx: f64 = (<f64>cxM - homeX) + WORLD_WF * 0.5;
    hdx = hdx - Math.floor(hdx / WORLD_WF) * WORLD_WF - WORLD_WF * 0.5;
    let hdz: f64 = (<f64>czM - homeZ) + WORLD_LF * 0.5;
    hdz = hdz - Math.floor(hdz / WORLD_LF) * WORLD_LF - WORLD_LF * 0.5;
    if (Math.abs(hdx) > 30.0 || Math.abs(hdz) > 30.0) continue;
  }
  const mx: i32 = gx & 7;
  const my: i32 = gy & 7;
  const mz: i32 = gz & 7;
  cellBuf[0] = <f64>cxM;
  cellBuf[1] = <f64>cyM;
  cellBuf[2] = <f64>czM;
  offBuf[0] = <f64>mx;
  offBuf[1] = <f64>my;
  offBuf[2] = <f64>mz;

  if (cxM != lastStdX || cyM != lastStdY || czM != lastStdZ) {
    const stdCur = voxels.get(cellBuf);
    gGets++;
    lastStdX = cxM;
    lastStdY = cyM;
    lastStdZ = czM;
    if (stdCur.getNumber("block") != 0.0) {
      voxels.clear(cellBuf);
      gCmds++;
      lastStdMode = 2;
    } else {
      lastStdMode = 1;
    }
  }

  if (lastStdMode == 2) {
    optBuf.setNumber("color", <f64>mCol).setNumber("materialId", <f64>mMat);
    microVoxels.set(cellBuf, offBuf, optBuf);
    gCmds++;
    gWrites++;
    continue;
  }

  const mCur = microVoxels.get(cellBuf, offBuf);
  gGets++;
  if (mCur.getNumber("block") != 0.0) {
    if (<i32>mCur.getNumber("color") == mCol && <i32>mCur.getNumber("materialId") == mMat) continue;
    optBuf.setNumber("color", <f64>mCol).setNumber("materialId", <f64>mMat);
    microVoxels.paint(cellBuf, offBuf, optBuf);
    gCmds++;
    gWrites++;
  } else {
    optBuf.setNumber("color", <f64>mCol).setNumber("materialId", <f64>mMat);
    microVoxels.set(cellBuf, offBuf, optBuf);
    gCmds++;
    gWrites++;
  }
}

// 7. Clean up any legacy fabrication_beam decoration from v1 entities.
// Dynamic long decorations are collidable physics shapes in Space and expand
// RapierContraptionPhysics.frameBroadphaseBounds to ~4x beam length, causing massive
// RapierTerrain micro-voxel collider rebuilds on high-detail worlds such as Aether Archipelago.
if (state.getBoolean("beamOn")) {
  self.decorations.remove("fabrication_beam");
  state.setBoolean("beamOn", false);
}

if (gWrites > 0 && BATCH_INTERVAL_TICKS > 1) {
  batchCd = BATCH_INTERVAL_TICKS;
}

state.setNumber("cIdx", <f64>cIdx);
state.setNumber("sub", <f64>sub);
state.setNumber("pass", <f64>pass);
state.setNumber("batchCd", <f64>batchCd);
state.setString("pendSet", pendArr.length > 0 ? pendArr.join(";") : "");
state.setNumber("totalWrites", state.getNumber("totalWrites") + <f64>gWrites);
state.setString(
  "status",
  paused
    ? ROLE_NAME + " PAUSED"
    : ROLE_NAME + " P" + pass.toString() + " [" + activeCx.toString() + "," + activeCz.toString() + "] " + (hostingOnly ? "64m" : "WORLD"),
);
`;
}

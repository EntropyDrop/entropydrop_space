# 完整迁移清单

> UI update: [Rust offline UI and interactions](UI_MIGRATION.md) supersedes the
> UI/input/import/tutorial rows below. All offline runtime bridges (worldgen,
> volumetric distant LOD, and entity physics + AssemblyScript/WASM simulation)
> are now pure Rust + macOS system frameworks (`JavaScriptCore.framework` for
> offline AssemblyScript compilation, `wasmi` for deterministic WASM execution).
> The built `build/Space Native.app` runs standalone offline with zero Node
> dependency at runtime.

当前目标是把 Space 的单机玩法与编辑功能迁到原生桌面端。按用户最新要求，本阶段不接入账号、多人、市场、AI/托管等在线服务。单机核心世界生成、远景体积 LOD、实体脚本/物理引擎、模拟检查点、行走碰撞和形状选区已全部迁至 Rust。

功能基线来自 `client/src/ui/react/store/UiPorts.ts`、`SpaceUiStore.ts`、`client/src/engine/controls/`、`engine/src/contraption/`、`engine/src/physics/`、`engine/src/scripting/` 和 `proto/`。本次只在 `native-space/` 中新增实现，未覆盖这些目录中的现有修改。

| 功能 | 当前状态 | 完成迁移还需要的工作 |
| --- | --- | --- |
| macOS 原生窗口、输入、剪贴板、截图 | Rust，可运行 | 系统文件对话框、输入法/无障碍、完整快捷键回归、多窗口 |
| Windows / Linux | 未实现 | 用户当前优先性能，后续决定是否增加后端 |
| Metal 体素与 UI 渲染 | Rust，可运行；32 面分组、16 字节面记录、16 面剔除、有序层级与父节点判断复用、4 线程筛选、粗剔除/排序结果复用、精确阴影缓存与三帧可见列表/UI 缓冲复用已默认启用 | GPU 剔除、间接绘制、完整游戏帧调度优化 |
| 环面世界和近场修正 | Rust，已对齐 Jacobian；20 个 Web 黄金坐标通过 | GPU 极端角度图像回归 |
| 近处地形、微方块流式加载 | Rust，已接入 `worldgen/` + `WorldSource` 本地生成与加载 | 大规模流式淘汰压测 |
| Nature / Copper Metropolis / Aether Archipelago / Tutorial | Rust，42 个黄金区块与 TypeScript SHA-256 100% 字节一致 | — |
| 全世界远景、细 LOD、遮罩交接 | Rust，已实现 `distant_lod.rs` (`VXL7` 区域生成、缓存、16-face 可见块、`VoxelLodPlanner`) 并与 TypeScript 对齐 | — |
| 灯光、阴影、透明、特效 | 原生 Ultra 主链已实现，默认最高画质 | 完整 Ultra 黄金图像回归、复杂透明相交；见 RENDERING.md |
| 飞行、行走、跳跃 | Rust，已接入 0.6×1.8 AABB、1.62 m 眼高、-24 重力、8.8 跳跃、`<= 0.5 m` 微格/台阶自动上台、实体平台搭载与安全下车 | 水下/斜坡细调 |
| 标准/微格建造、擦除、取色、涂色 | Rust，可运行（含连续笔刷、整笔撤销、取色、目标轮廓、调色板/渐变） | — |
| 矩形选区、复制/剪切/删除/填充/涂色 | Rust，已接入 `Box`/`Cylinder`/`Sphere`/`Stairs`/`Line` 及连通选区贴合边界轮廓 | — |
| 地形撤销/重做 | Rust，可运行 | 统一实体、背包和复杂建模事务历史 |
| Hammer 放置工作流 | 部分（半透明几何预览、微格锚点、粘贴/方块旋转） | 任意实体/Item 旋转与世界约束完整回归 |
| Wrench 抓取、支点、吸附、合并、拆离 | 部分：真实面拾取、抓取、网格定位、旋转、取消、双击启停、右键检查 | 支点、组件合并/拆离、表面吸附和完整变换控件 |
| 实体放置、复制、位置/旋转、删除 | 部分；已接入场景真实面拾取 | 变换控件、编辑中的统一历史记录 |
| 组件树、名称、BodyConfig | 部分 | 装饰立方体添加已接入建模工具；仍需新增/删除/重父级、子树安装/复制和完整装饰编辑 |
| 点/铰链/焊接约束 | Rust，已接入 `simulation/physics.rs` (`Point`/`Hinge` 限位/`Weld` 与外部世界锚点) | 原生约束可视化编辑 UI |
| 物理、碰撞、CCD、睡眠 | Rust，已接入 `simulation/physics.rs` (60 Hz / 3 子步、SAT OBB-地形/实体碰撞、重力状态机) | — |
| AssemblyScript 编辑与 Run/Stop | Rust + macOS `JavaScriptCore.framework` 离线编译器 + `wasmi` 纯 Rust WASM 沙箱 (`100_000` fuel、时间/内存/句柄预算与 `__resetGlobals` 复用) | — |
| 脚本错误、控制台 | 原生 UI + Rust 沙箱 | 精确源码行号美化 |
| 本地实体消息 | Rust，`ctx.messages.send` / `received` 端到端通过 | 服务器在线路由 |
| 座位和驾驶输入 | Rust，已接入驾驶输入、座位姿态与安全下车防卡墙 (`dismount_safely`) | — |
| 角色、皮肤、头像、动画 | 部分：本地默认皮肤、六部位人物、第一人称手臂、三视角、行走/乘坐姿态 | Web CuteCharacter 比例与覆盖层完全一致 |
| 声音、音乐、粒子 | Rust 音效 + 背景音乐（`lewton`） | 粒子特效渲染 |
| `.edpb` BlockSet / Entity / Item / ColorSet | Rust，代表性字节对照与装饰/212 材质校验通过 | — |
| 本地背包 | Rust，已支持 99 槽与旧存档迁移 | — |
| 原生保存/恢复 | Rust，已接入运行中实体的状态变量与运动检查点 (`Save.checkpoints`) | — |
| 模型导入/体素化、文字生成 | Rust，OBJ/GLTF/STL/FBX/ZIP + 字体体素化 | — |
| 导航、地名、地图/小地图 | Rust，本地世界地标索引与小地图 | — |
| 新手教程和全部课程 | Rust，已接入离线新手引导 | — |
| 登录、账号、个人数据 | 未接入（单机范围外） | 在线服务 |
| 多人、在线地形/实体同步 | 未接入（单机范围外） | 在线服务 |
| 市场、搜索、下载、发布 | 未接入（单机范围外） | 在线服务 |
| 托管、额度/账单、密钥管理 | 未接入（单机范围外） | 在线服务 |
| AI 建造、行为 Agent、生成任务 | 未接入（单机范围外） | 在线服务 |
| 发布与更新 | 可独立运行的 `Space Native.app`（内置编译后编译器包与资源；默认存储目录 `~/Library/Application Support/EntropyDrop/SpaceNative`） | Apple Developer 公证与自动更新器 |

## 当前执行边界

```text
winit / egui
    │ 输入、UI 与编辑
    ▼
Rust World + Worldgen + Distant LOD + Editor + Save (含 checkpoints)
    ├── Rayon 网格任务 ────► Metal 常驻面缓冲 + shader ──► CAMetalLayer
    ├── Rayon 体积 LOD ────► distant_lod.rs (VXL7 / VisibilityBlock)
    └── space-simulation ──► Rust 刚体/约束物理 + wasmi WASM 沙箱
                              └─► 首次脚本编译经 JavaScriptCore 离线编译器
```

运行时完全不启动 Node 进程或外部浏览器：`Space Native.app` 可复制到任意位置在纯净 `PATH=/usr/bin:/bin` 下独立运行。

## 接下来的实施顺序

1. 优先完成渲染验收：Ultra 黄金图像、远近过渡、完整世界移动轨迹和性能采样。
2. 完成离线编辑闭环：精确实体拾取、完整选择/预览、实体历史、Wrench/Hammer、组件/约束/装饰编辑、角色与驾驶。
3. 达到渲染可比较条件：相同细 LOD、远景、遮罩、光照、抗锯齿和相机轨迹；采集 CPU/GPU 的 p50/p95/p99 与输入延迟。
4. 在线协议暂不纳入当前阶段；单机流程不依赖登录、同步、市场或托管。
5. 用黄金数据与共享引擎测试逐模块替换 Node：地形、实体图、动作协议、物理、Wasm 宿主；替换前后数据和行为必须一致。
6. 完成全部课程/导入/账号场景和长时间恢复测试，移除过渡依赖，制作可独立分发的应用包。

## 完成判定

完整单机迁移必须同时满足：表中离线用户操作均有可用原生入口；原有文件协议、存档与脚本行为经过对照；单机关键工作流可在新客户端完成；性能基准使用同一工作负载。在线功能暂不纳入该验收。当前原生窗口和自动测试通过，不代表这些完成条件已经满足。


## Web behavior sync, 2026-11-02

G now assembles terrain selections in place into stopped, kinematic entities,
without automatically opening a panel; C edits the aimed entity. Assembly has
atomic terrain/entity undo and redo. Gravity transitions, automatic mass and
imported body settings match the shared Web behavior. The tutorial system and
course-specific nameplates were subsequently added in the Rust UI migration.

Native now restores verified local coarse coverage before full refinement,
retains last-good geometry on adapter failures, and treats corrupt/missing
coverage as optional cache misses. Edited zones skip base coverage. The original
quality budgets and final LOD planner are unchanged. Near requests reuse demand
ordering; full-source loading no longer waits 500 ms between completed batches.
Details and measured limits: [native sync report](../client/docs/reports/performance-native-sync-2026-11-02.md).

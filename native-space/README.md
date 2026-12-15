# Space Native

Space 的 Rust 桌面客户端，当前使用 **winit + egui + 直接 Metal 渲染**，先面向 Apple Silicon macOS。当前按单机游戏运行：无需登录，世界、背包和编辑保存在本地；本阶段不接入联网服务。

Space 的纯 Rust 单机桌面客户端，使用 **winit + egui + 直接 Metal 渲染** 面向 Apple Silicon macOS。离线游玩：无需登录、无需 Node 运行时；世界生成、体积远景 LOD、物理约束、AssemblyScript 离线编译（`JavaScriptCore.framework`）与 WASM 沙箱（`wasmi`）、本地背包与存档（含运行检查点）全部内置于 Rust 原生进程。详见 [MIGRATION.md](MIGRATION.md)。

## 启动

从仓库根目录执行，或双击 `launch.command`：

```sh
./native-space/launch.command
```

默认以 **Ultra 最高画质**打开 Aether Archipelago：100% 原生分辨率、4× MSAA、4096 阴影、HDR、云层、接触阴影、光束、泛光、AgX 与 FXAA。全世界远景在后台生成；Settings reports coverage and refinement separately; wait for `refined 128/128` before comparing settled performance.详见 [渲染验证](RENDERING.md)。也可以指定世界：

```sh
./native-space/launch.command --world=nature
./native-space/launch.command --world=copper-metropolis
```

默认启用每实例 32 面成组绘制、远景每 16 面的保守剔除和无损 16 字节面记录；移动时使用有序层级筛选、4 个固定工作线程和复用的 CPU 可见列表。主视角与阴影分别计算可见列表，不改变分辨率、LOD 或 Ultra 特效；无法无损打包的几何保留原格式。

层级筛选向子节点传递已经证明成立的视锥平面和朝向条件，避免重复测试。粗剔除的平面参数每帧只计算一次，网格可见性结果在筛选和提交之间复用；绘制排序每个网格只计算一次距离，并保留原来的透明顺序与距离相同时的名称顺序。

阴影按输入精确缓存：静止和原地转头可以复用，相机位置、地形/实体几何、实体姿态、投影或远近遮罩变化时更新。可见列表与 UI 使用三帧独立 Metal 缓冲，GPU 完成后才覆写；未变化的列表在对应帧槽内免重复复制。每帧公共参数按绘制通道绑定一次。Apple GPU 上的 4× MSAA 临时附件使用片上 memoryless 存储，仍保留原分辨率和颜色/深度 resolve。

脚本会安装隔离在 `.toolchain/` 中的 Rust 工具链、下载锁定的 Cargo 依赖，再构建和打开 `build/Space Native.app`。编译阶段会通过 `esbuild` 打包离线 AssemblyScript 编译器嵌入二进制中；**运行时不依赖 Node 或仓库源码**。

编译依赖：Apple Silicon macOS、Xcode Command Line Tools、`protoc` 以及仓库已安装的 `node_modules/.bin/esbuild`（仅构建期使用）。本机已用 Rust 1.99.1 和 Apple M1 Pro 验证。Metal 着色器在运行时编译，不需要完整 Xcode。

打包后的 `build/Space Native.app` 可以独立复制到任意位置或 `/Applications` 下运行；当未传 `--root=` 且在应用包内启动时，默认把世界与存档保存在 `~/Library/Application Support/EntropyDrop/SpaceNative`。

## 可以操作的功能

- 三个现有世界的近处地形按需加载；标准方块、0.125 m 微方块、精确环面近场修正、体积远景、Ultra 灯光和材质。
- 纯 Rust 建造、擦除、涂色、取色，`Box`/`Cylinder`/`Sphere`/`Stairs`/`Line` 及连通选区边界轮廓，复制、剪切、填充、删除、旋转与原子撤销/重做。
- 导入和导出 inventory v8 `.edpb`：BlockSet（含装饰与 212 材质）、Entity、Item、ColorSet；99 槽本地背包。
- 本地装配与实体编辑：G 原地组装为停止态实体，C 编辑准星所指实体，Wrench 拖拽、旋转、启停、查看；Web 同参数行走碰撞（0.6×1.8 AABB、1.62 m 眼高、`<= 0.5 m` 台阶自动上台、移动实体搭载、安全下车）。
- Run/Stop、纯 Rust 刚体/约束物理与 SAT 碰撞、`JavaScriptCore` + `wasmi` AssemblyScript 沙箱（燃料/时间/内存限制、实例复用、组件/世界交互、本地消息、座位驾驶）。
- 独立原生存档、自动保存、PNG 截图：保存地形编辑、构造态与运行中实体检查点、背包和相机。

简单体验：Backpack → **Load example entity** → 点击背包条目装备 → Enter 进入控制 → 左键放置 → Esc → Entities → 选择实体 → **Run physics & scripts**。示例含两个组件、铰链、座位、发光装饰和脚本。

默认 HUD 使用深色青绿主题，底部是与 Web 顺序一致的七槽工具栏。默认角色皮肤随程序打包，复用 `client/skin_D2A9EB7A.png`，支持第一人称手臂、第三人称背面/正面、简单行走摆动和乘坐姿态。F5/F3 切换视角，视角写入本地存档；人物比例/覆盖层仍是原生简化实现。

点击场景或按 Enter 进入控制，Esc 释放鼠标并取消正在抓取的实体。WASD 移动，Space/Q 升降，Shift 加速，F 切换飞行/简化行走，Home 返回出生点。B/E 打开背包，O 打开设置；顶部 Tools 打开工具参数。

| 按键 / 工具 | 当前单机操作 |
| --- | --- |
| 1 选择器 | 左键定两个角，显示轮廓；Ctrl/Cmd+C/X 复制/剪切，Delete 删除选区 |
| 2 锤子 | 装备背包内容或 Ctrl/Cmd+V 进入预览；左键放置，右键取消；R 旋转复制的方块 |
| 3 扳手 | 对实际实体面拾取；按住左键抓取、滚轮调距离、R 旋转；松开提交、Esc 取消；双击启停，右键检查 |
| 4 铲子 | 按住左键移除、右键建造标准方块；连续笔刷合并为一次撤销 |
| 5 微雕 | 0.125 m 雕刻/建造；雕刻标准方块时先展开为微体素，撤销恢复原方块 |
| 6 画笔 | 按住左键涂色，右键取色与材质 |
| 7 建模 | 向已选中的停止实体添加装饰立方体；Tools 调尺寸、颜色和材质，右键打开实体属性 |

Tab（控制中）切换 1 m / 0.125 m 网格，Ctrl/Cmd+Z / Shift+Ctrl/Cmd+Z 撤销/重做地形，Ctrl/Cmd+S 保存，F12 截图。V 在 5 m 内进入座位，再按 V 下车。松开鼠标或切换工具会结束连续笔刷，失去窗口焦点会释放控制。

工具栏已经接通基本编辑闭环，仍未完成 Web 全部工具语义：扳手的组件合并/拆离、支点编辑与完整变换控件、实体编辑统一撤销、任意实体模板旋转、复杂建模及选区形状仍待迁移。当前行走碰撞不等同于 Web 玩家控制器；完整 Ultra 对齐与复杂透明排序仍以迁移表为准。

## 验证

```sh
sh native-space/tools/bootstrap-rust.sh --checks
sh native-space/tools/check.sh
```

检查纯 Rust 离线闭环：`cargo fmt --check`、`clippy --all-targets -- -D warnings` 与 70 项单元/集成测试（worldgen、distant LOD、protobuf、编辑撤销、physics/wasmi 模拟与检查点、行走碰撞、选区轮廓）。

GPU 验证需要本机 Metal 访问权限：

```sh
sh native-space/tools/cargo.sh build --release --offline
native-space/target/release/space-native --smoke --world=aether-archipelago
```

输出在 `results/aether-archipelago-smoke.{png,json}`，包含实际 GPU、面数、draw calls 和 GPU 时间。这是运行正确性验证，**不能用于声称比 Web/Godot 快**：不带 `--lod-zones=128` 的 smoke 只渲染近景，且未与 Web 统一完整游戏工作负载。性能比较必须统一相机、分辨率、LOD、材质、抗锯齿和工作负载。

三项优化的同画质对照（运行前关闭原生窗口）：

```sh
native-space/target/release/space-native --profile-optimized --world=aether-archipelago --lod-zones=128
```

输出 `results/aether-archipelago-optimized-profile.json` 及七组优化前后 PNG；包含 720p / 1440p 静态采样、连续移动和材质/接缝/过渡区域检查。

本轮 CPU 剔除优化单独复现：

```sh
native-space/target/release/space-native --profile-culling --world=aether-archipelago --lod-zones=128
```

输出 `results/aether-archipelago-culling-profile.json`；对比上一版线性细粒度剔除和当前层级/并行路径，包含两轮移动采样及逐帧有序可见列表断言。

阴影与帧资源复用的同条件对照：

```sh
native-space/target/release/space-native --profile-frame-reuse --world=aether-archipelago --lod-zones=128
```

输出 `results/aether-archipelago-frame-reuse-profile.json`，分别比较静止、原地转头、平移/转向、带固定 UI 的移动场景；包含三帧在途缓冲回归和阴影失效图像断言。UI 场景计入 GPU 绘制与缓冲上传，未计入 egui 布局/细分时间。

天空移动稳定性回归（无需加载世界）：

```sh
native-space/target/release/space-native --validate-sky
```

冻结云动画，在平面、环面以及两个周期接缝连续平移 128 帧，检查天空图像保持稳定，同时确认转头仍改变天空视角。保留完整 Ultra 后处理，输出 `results/sky-validation.json`；超过浮点/量化误差容限时以非零状态退出。

最新 CPU 筛选与提交优化的配对对照，以及实例分组诊断：

```sh
native-space/target/release/space-native --profile-submission --world=aether-archipelago --lod-zones=128
native-space/target/release/space-native --profile-groups --world=aether-archipelago --lod-zones=128
```

分别输出 `results/aether-archipelago-submission-profile.json` 和 `results/aether-archipelago-groups-profile.json`。前者以本轮优化前的默认路径为基线，包含静止、转头、移动、带 UI 移动，以及可见列表/画面/在途缓冲回归；后者只诊断每实例 8–256 面，默认仍为 32 面。运行前关闭原生窗口。

## 目录与数据边界

| 路径 | 用途 |
| --- | --- |
| `src/metal_renderer.rs`, `shaders/space.metal` | 直接 Metal 绘制、GPU 缓冲、UI、读回截图 |
| `src/world.rs`, `geometry.rs`, `streaming.rs` | Rust 体素数据、贪心网格、接缝、流式加载 |
| `src/editor.rs`, `camera.rs`, `app.rs` | 原生编辑、输入、窗口和界面 |
| `src/protocol.rs`, `build.rs` | 从仓库规范 `.proto` 生成并验证 Rust 协议 |
| `src/storage.rs` | 原子写入、压缩存档和世界来源验证 |
| `src/runtime.rs`, `tools/runtime-*.ts` | 临时独立进程模拟接口 |
| `src/distant.rs`, `tools/distant*.ts` | 生产体积 LOD、源缓存预算、编辑覆盖与有界跨进程传输 |
| `tools/terrain.ts` | 复用生产生成器导出和按需补充地形 |
| `tests/`, `examples/` | 跨语言固定样例和集成测试 |

`data/`、`saves/`、`exports/`、`results/`、`build/`、`target/` 和 `.toolchain/` 均为本目录内的生成内容。原生存档不覆盖浏览器或 Godot 数据。更换生成器源码会触发来源校验，不能直接把旧存档套到新地形上。

实体脚本仍由现有 AssemblyScript/Wasm 沙箱执行，没有给脚本添加文件、进程或网络能力。适配器不监听 HTTP 端口；主进程通过有界 stdin/stdout 通道通信，脚本和物理不会阻塞 Metal 主线程。联网、账号和市场尚未接入。

Further culling work (2026-11-02): ancestors pass proven planes, facing and
camera-local blend bounds down to leaves. Distant nodes with proven facing skip
distance calculations. Compare against the previous defaults with:

```sh
native-space/target/release/space-native --profile-leaves --world=aether-archipelago --lod-zones=128
```

In paired samples, turning CPU encode time falls 2.6–3.4% and moving with UI
3.5–5.5%. Ordinary movement is essentially unchanged; no GPU improvement is
established. Seven image pairs are pixel-identical. See `RENDERING.md` and the
Web port report at `../client/docs/reports/performance-native-port-2026-11-02.md`.

GPU bandwidth and actual-window comparisons (Ultra remains unchanged):

```sh
native-space/target/release/space-native --profile-gpu --world=aether-archipelago --lod-zones=128
'native-space/build/Space Native.app/Contents/MacOS/space-native' --profile-window-gpu --world=aether-archipelago
```

The window diagnostic does not save player state. Keep the window focused and visible;
focus loss, occlusion or resizing during sampling fails the comparison. It prewarms a moving
path, then interleaves candidate and identical-code controls. See
[GPU measurements and limits](../client/docs/reports/performance-gpu-port-2026-11-02.md).

Window submission comparison (same Ultra shaders and quality):

```sh
native-space/target/release/space-native --profile-frameflow --world=aether-archipelago --lod-zones=128
'native-space/build/Space Native.app/Contents/MacOS/space-native' --profile-window-frameflow --world=aether-archipelago
```

The default Ultra path submits offscreen scene work before acquiring a drawable
and merges FXAA with UI rendering. The diagnostic compares the previous frame
submission with these defaults; it also fails if a drawable is unavailable
during a measured block. See the
[frame submission report](../client/docs/reports/performance-frameflow-2026-11-02.md).


## Web interaction and local LOD sync (2026-11-02)

The native controls follow Web commit `023a325`: G assembles the selection
without opening a panel; C edits the entity under the crosshair. New assemblies
start stopped and kinematic, with gravity disabled and automatic mass. A deliberate
switch to Dynamic enables gravity; reselecting Dynamic preserves an explicitly
disabled gravity setting. Carrying an entity preserves its authored body settings.
Imported entities retain their existing settings. The Rust UI migration now includes the local tutorial world and course/nameplate UI.

The optional local coverage cache is keyed by world, seed, generator and terrain
source hash. Returning to a world restores verified 64-unit coverage before full
sources are refined at the original budgets. Edited zones skip base coverage;
corrupt or missing cache entries are misses, and caching failures do not discard
last-good coverage. This path is entirely offline. Coverage is not the same as
completed refinement: Settings shows both counts.

Fine sources load as soon as the previous batch has been uploaded. Near chunk
demand is reused until the chunk center or radius changes, and an unchanged,
fully refined view does not repeatedly request LOD planning. Packed IPC uses
bulk typed-array writes while retaining exactly the same face/visibility bytes.

```sh
node native-space/tools/benchmark-lod.ts
native-space/target/release/space-native --profile-window-startup
native-space/target/release/space-native --profile-window-streaming
```

The first command verifies final and moving geometry hashes in balanced legacy/
optimized runs. Window diagnostics keep Ultra settings and never write player
saves. The startup reference uses `SPACE_NATIVE_LEGACY_LOD=1` and
`SPACE_NATIVE_LEGACY_STREAMING=1`; the streaming benchmark interleaves the two
main-thread scheduling paths with identical-code controls. Keep its window
focused and unoccluded. Normal gameplay does not change VSync defaults.

Results and limitations: [native sync report](../client/docs/reports/performance-native-sync-2026-11-02.md).


## Native offline UI

See [UI_MIGRATION.md](UI_MIGRATION.md) for the Rust-owned UI, editing commands,
file formats, controls, validation and remaining engine boundaries. Build normally
with `sh native-space/tools/bundle.sh`. For UI tests that must not modify saves,
use `sh native-space/tools/ui-validation.sh` and open its separate validation app.

The interface follows the Web pixel theme. B opens the backpack, C edits the aimed
entity, O opens settings, and Escape releases the pointer or closes a modal.
Hammer placement uses click → pin/adjust → Enter. Shift-click attaches an Item to
a component. Modeling uses right-drag to create and left-drag to move decorations.

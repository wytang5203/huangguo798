# 本地（免 Docker / 免 VS MSVC）打 Android 安装包

本项目是 **Tauri 2** 应用（React 前端 + Rust 后端）。Windows 上常规做法需要 Visual Studio 的 MSVC C++ 编译器，
本机没有该组件且未开启开发者模式，因此这里改用 **MinGW-w64 + Rust GNU 主机工具链 + Android NDK 交叉编译**，
全程不需要 Docker、不需要管理员权限、也不需要符号链接权限。

## 一、工具位置（全部已复制到项目内 `tools\`）

| 用途 | 路径 | 来源 |
| :--- | :--- | :--- |
| Node.js / npm / pnpm | `tools\node\` | `D:\428\nodejs`（v24.13.0，pnpm 10.34.9） |
| JDK 17 | `tools\jdk\` | `D:\428\新建文件夹\jev-android\jdk-17` |
| Android SDK + NDK r27 | `tools\android-sdk\` | `D:\428\新建文件夹\jev-android\sdk`，NDK 由 sdkmanager 补装 |
| MinGW-w64 (gcc 14.2) | `tools\mingw64\` | `D:\428\AgnesStudio-master\tools\mingw\mingw64` |
| Rust 工具链 | `tools\rust\` | rustup 安装（含 `stable-x86_64-pc-windows-gnu` 与 4 个 android target） |
| pnpm 依赖仓库 | `tools\pnpm-store\` | 首次 `pnpm install` 生成 |

Rust 相关环境变量必须指向项目内：

```
RUSTUP_HOME     = c:\HGhub-main\tools\rust\rustup
CARGO_HOME      = c:\HGhub-main\tools\rust\cargo
RUSTUP_TOOLCHAIN= stable-x86_64-pc-windows-gnu
JAVA_HOME       = c:\HGhub-main\tools\jdk
ANDROID_HOME    = c:\HGhub-main\tools\android-sdk
NDK_HOME        = c:\HGhub-main\tools\android-sdk\ndk\27.2.12479018
```

## 二、一键打包

```bat
c:\HGhub-main\tools\build-apk.bat
```

产物：`c:\HGhub-main\dist-android\HGHub_arm64_debug.apk`（约 28 MB，debug 签名，可直接安装）

脚本内部两步：

1. `pnpm exec tauri android build --apk --debug --target aarch64` —— 先跑 `beforeBuildCommand`（`pnpm build`
   做 TypeScript 检查 + Vite 打包，前端资源会被编进 `.so`），再编译 `libhuangguo_client_lib.so`。
   这一步最后会因「没有权限创建符号链接」而报错，**属预期**，`.so` 已经产出在
   `src-tauri\target\aarch64-linux-android\debug\`；
2. `tools\build-apk-gradle.bat` —— 用 NDK 的 `llvm-strip` 去掉调试符号（196 MB → 21 MB），
   复制进 `jniLibs\arm64-v8a\`，然后 `gradlew assembleDebug` 打包，
   并用 `-x rustBuild*` 跳过 Gradle 里那个需要 `tauri android dev` 服务器地址的 Rust 任务。

## 三、安装到手机

手机开启「USB 调试」并连上电脑后：

```bat
c:\HGhub-main\tools\android-sdk\platform-tools\adb.exe install -r c:\HGhub-main\dist-android\HGHub_arm64_debug.apk
```

没有数据线也可以：把 APK 拷到手机里，用文件管理器点击安装。

> 注意：模拟器不可用（本机未开启 Hypervisor），只能用真机。

## 四、包信息

- applicationId：`com.hghub.huangguo`
- 版本：`versionName 1.2.3` / `versionCode 1002003`
- minSdk 24，targetSdk 36
- ABI：`arm64-v8a`（仅 arm64，绝大多数手机适用）
- 签名：Android Debug key（`CN=Android Debug`），可直接侧载安装

## 五、常见改动后的重打包

| 改动内容 | 需要重跑 |
| :--- | :--- |
| 只改前端（`src/**`） | `tools\build-apk.bat`（Rust 会命中缓存，很快） |
| 改 Rust（`src-tauri/src/**`） | `tools\build-apk.bat`（会重新编译 `.so`，首次约 5–10 分钟） |
| 改 `tauri.conf.json`（应用名/版本/图标） | 重跑 `tools\build-apk.bat`（图标另用 `pnpm android:icons`） |

Gradle 的下载源已改为腾讯云镜像（`src-tauri\gen\android\gradle\wrapper\gradle-wrapper.properties`），
避免 `services.gradle.org` 卡死。

## 六、如果要正式发布（release 包）

`src-tauri\gen\android\app\build.gradle.kts` 目前没有配置 release 签名，`assembleRelease` 产出的是未签名包。
正式签名需要自己生成 keystore 并在该文件里加 `signingConfigs`，再执行
`gradlew assembleRelease -x rustBuildArmDebug -x rustBuildArm64Debug -x rustBuildX86Debug -x rustBuildX86_64Debug`
（release 的 `.so` 需先用 `tauri android build --apk --target aarch64` 编出来，路径在 `target\aarch64-linux-android\release\`）。

## 频道（分类）与官网同步

分类页不再写死，而是**每次动态抓官网首页的频道导航**（`id="hg-home-nav-list"`，
只取 `data-nav-key` 以 `video_` 开头的项），官网增删频道，App 自动跟随，**无需发版**：

- Rust：`src-tauri/src/lines.rs` 的 `public_categories()` / `parse_nav_channels()`，
  命令注册在 `src-tauri/src/api.rs` 的 `api_categories`（失败回退 `fallback_categories`）。
- 前端：`src/pages/Category.tsx` 用 `api.categories()` 动态渲染；某分类请求返回
  410/404/已删除时（`isGone` 判定）自动隐藏该入口，不再留死卡片。

> **gradle 缓存「老毛病」已根治**：`tools\build-apk-gradle.bat` 在跑 `gradlew` 前会**无条件删除**
> `app\build\intermediates\merged_native_libs` 与 `app\build\outputs\apk` 两个中间产物目录
>（只删 build 中间物，不碰 `jniLibs` 的新 `.so` 和 Rust `target`），强制用刚 strip 的 `.so` 重打包。
> 所以现在直接跑 `tools\build-apk.bat` 一键就能出 27.6MB 正常体积的 APK，**不再需要手动清缓存**。
> （历史：`merged_native_libs` 会缓存旧 `.so`，strip 后新库复制进 `jniLibs` 时 gradle 有时判
> up-to-date 不重新 merge，导致 APK 塞进旧库 → 体积异常 50MB / 190MB+。）

## 国内免代理获取最新线路（hgai10.com）

默认主站已统一为 `hgai10.com`（**国内免代理直连可用**），`huangguoai.com` 降为备用线路（大陆需代理）。
`https://hgai10.com` 是官方「官方最新地址入口」页，它用 `data-route-share-host` 列出**当下真正在线**的带随机前缀线路
（例 `11782.qxeylvrkf.cc` / `9d8c4a.hvgbwwrxd.cc`），比按根域拼大学子域更准。

已把它加进「获取线路」回退链（`src-tauri/src/lines.rs`）：

- `NAV_PAGES = ["https://hgai10.com/", "https://huangguoai.ai/"]`（免代理源优先）；
- `extract_nav_hosts()` 提取 `data-route-share-host`（完整在线 host，`build_mirror_items(hosts, [])`
  直接输出，不拼子域）；没有该属性才退回 `extract_nav_tails()`（根域 + 大学子域）。
- 回退链：发布页(pages.dev) → 种子接口 → **导航页(hgai10.com 优先)** → 内置种子。

效果：国内直连时，即使发布页/主站要代理，`mirrors()` 也能从 `hgai10.com` 拿到当前可用线路，
用户切到这些线路即可登录，无需代理。

> 验证：对 `hgai10.com` 实跑 `extract_nav_hosts` 解析出 `11782.qxeylvrkf.cc`、`9d8c4a.hvgbwwrxd.cc`；
> 新 `.so` 含 `hgai10.com` / `data-route-share-host` 字符串（`tools\check-so.cjs` 校验）。

## 四个端统一默认 hgai10.com

默认线路 `hgai10.com` 国内可直连，备用 `huangguoai.com` 需代理（仅作兜底 / 兼容旧 token）。
线路固定清单在 `src-tauri/src/lines.rs` 的 `FIXED` 与 `server/src/lines.mjs` 的 `FIXED`，两边必须一致。

`src/store.tsx` 的启动门闸对**全平台一致**：先探当前线路，通就放行；不通再调
`api.lineRefresh()`（导航页 + 固定线路一起探测）切到可用线路，`bumpLineVersion` 让首页按新线路重载。

**判据双通道**（`src-tauri/src/lines.rs` 的 `refresh()`）：一条线路只要
**「加密握手成功 OR 明文 GET /api/home 成功」任一**就算可用——因为加密握手对某些线路
可能误判失败，但明文 public 接口通了就说明能加载首页。

`isLineError`（`src/api.ts`）正向命中网络/代理/超时特征（"请确认代理"/"operation timed out"/
"请求失败"/"超时"/HTTP 4xx-5xx）即判线路问题，用于首页失败自愈兜底（`Home.tsx` 首次加载
失败且 `isLineError` → 自动 `lineRefresh` 换线重试一次）。

## 两条硬规则（改这个仓库前先读，别再推理一遍）

### 1. `hgai10.com` 是「最新地址入口」导航页，不是内容站

- 作用：用 `data-route-share-host` 列出现时在线的线路 host（例 `11782.qxeylvrkf.cc`），
  由 `extract_nav_hosts()` 解析，`NAV_PAGES` 首选（国内免代理）。
- **判断它是否可用只看能否解析出线路 host**；不要数 `hg-drama-card` 卡片、不要请求它的 `/api/*`
  —— 它不是内容站，0 卡片 / 404 都正常。
- 默认线路（`DEFAULT_BASE` / `FIXED`）是四端既定设计，不要擅自判定"默认域名已废"或建议更换。
- 内容数据（`/`、`/newest`、`/ai-duanju/`、`/ranks/hot/`、`/api/*`）都在**线路域名**上，不在导航页上。

### 2. `server/src/commands.mjs` 与 `src-tauri/src/api.rs` 必须逐条一致

同一个后端有两份实现：Web = `server/src/commands.mjs`；Windows/macOS/Android/iOS = `src-tauri/src/api.rs`
（含 `lines.rs` / `net.rs`）。改任一端必须同步另一端，逐项核对：

1. 命令清单（`generate_handler!` / `handlers` 一一对应，不多不少）
2. 参数默认值（如 `page/size/ep` 的 `|| 1`、`size || 20`）
3. URL / 查询串 / 请求头 / UA / 超时
4. 解析与后处理函数（`officialHome`、`parseHomeCards`、`fixCovers`、`officialChannelOrder`、
   `channelPage`、`originalPage`、`parseRankPage`、`normalizePlayInfo` …）
5. 缓存 TTL、回退顺序、重试次数（例：抓官网页面 Web 端 2 次尝试 → Rust 端也必须 2 次）
6. 线路：`lines.mjs` 与 `lines.rs` 的 `FIXED` / `NAV_PAGES` / 探测判据 / 预算必须相同

核对命令：

```powershell
Select-String -Path .\server\src\commands.mjs -Pattern '^(export )?(async )?function \w+'
Select-String -Path .\src-tauri\src\api.rs    -Pattern 'pub async fn api_|^(async )?fn \w+'
```

改完手动触发 `.github/workflows/mobile.yml` 出包，三端 job 全绿再从 Artifacts 下载。

## 最新网址经常失效 → 一键「获取最新网址」自愈

背景：最新线路经常失效，用户每次都要手动"获取最新网址"。加了一条自愈链：

**Rust（`src-tauri/src/lines.rs` + `api.rs`）**
- `lines::refresh()`：拉导航源（`NAV_PAGES`，国内免代理 hgai10.com 优先）拿当下在线线路
  （`data-route-share-host`），并发探测（`probe_api`，整体预算 12s、上限 24 条），
  返回第一条握手成功的线路 `picked` + 全部探测结果；导航源全挂时回退 `mirrors()` 再探测。
- `api::line_refresh` 命令：调 `refresh()`，若 `picked` 与当前 base 不同就 `set_base` 切换并
  清 session（跨站点要重新登录），返回 `{ picked, switched, source, candidates, ok_count, probes, base }`。

**前端**
- `api.ts` 加 `lineRefresh()` 与 `isLineError(msg)`（区分"线路失效" vs "账号密码错"）。
- `LinePicker.tsx`：新增主 CTA「获取最新网址（自动切到可用线路）」按钮，调 `lineRefresh`，
  切换成功提示"需重新登录"并 `bumpLineVersion`。
- `LoginModal.tsx`：登录/注册失败且 `isLineError` 时，自动 `lineRefresh` 换线路重试一次。
- `Home.tsx`：首页首次加载失败且是线路问题时，自动 `lineRefresh` 换线路重载（`selfHealedRef`
  防死循环，只自愈一次；翻页失败不自愈）。

> 效果：国内用户主站要代理时，登录/首页失败会自动走 hgai10.com 拿最新线路切过去；
> 用户也可在「线路」页手动点「获取最新网址」。iOS 侧同源生效（同一套 Rust + React）。

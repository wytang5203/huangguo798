# iOS (IPA) 构建说明 —— 为什么不能在 Windows 上出，以及怎么做

## 0. 最省事的办法：直接下载官方已发布的 IPA

原始发行来源 [Kepler16f/HGhub](https://github.com/Kepler16f/HGhub) 的 `v1.2.3` Release 里已经同时提供（当前维护仓库是 [wytang5203/huangguo798](https://github.com/wytang5203/huangguo798)，两者不是同一个仓库）：

| 文件 | 大小 | 说明 |
| :--- | :--- | :--- |
| `HGhub_1.2.3_arm64.apk` | 9.5 MB | **已签名**（release key，`CN=HGhub`），可直接装 |
| `HGhub_1.2.3_ios.ipa` | 3.5 MB | **未签名生产包**（`Payload/HGhub.app`，arm64 Mach-O），TrollStore / 自签工具安装 |

本项目已下载到 `dist-mobile/`：

```
dist-mobile/HGhub_1.2.3_arm64.apk
dist-mobile/HGhub_1.2.3_ios.ipa
```

> 官方 APK 与本地自建的 debug APK 签名不同（`CN=HGhub` vs `CN=Android Debug`），
> **不能互相覆盖安装**，换包前先卸载。只有"改了代码想自己出包"才需要下面的构建流程。

## 结论先说

**这台 Windows 机器出不了 `.ipa`，任何"装个工具再绕一下"都不行。**
原因不是我们缺工具，而是 Apple 的限制：

- iOS 的编译产物必须链接 Apple 的 **iPhoneOS SDK / clang 工具链**，Xcode 与这套 SDK **只有 macOS 版本**，微软商店和第三方都没有 Windows 移植；
- 打包成 `.ipa` 还要经过 `xcodebuild archive` + `codesign`（哪怕不签名，`xcodebuild` 本身也只在 macOS 运行）；
- Tauri 官方对 iOS 的支持同样限定 host 必须是 macOS（`tauri ios init` / `tauri ios build` 在 Windows 上不存在）。

所以 Android 我们已经本地出包了，**iOS 只能换环境**。

## 自己改代码后，两端包怎么保持同步

单机 Windows 不可能同时出 APK 和 IPA，但"同一份代码、同一次运行"出两个包是可以做到的，
做法是让构建发生在**远端**（两个 job 跑同一个 commit）：

- 新增的工作流 `.github/workflows/mobile.yml`（手动触发，**不需要任何签名 secret**）
  在 `ubuntu-latest` 上出 Android debug APK、在 `macos-15-intel` 上出 iOS 未签名 IPA
  （**不要用 `macos-latest`**：它已是 arm64 运行器，容量紧张时排队 15 分钟就被取消，
  详见 `docs/github-actions-build.md`）；
- 仓库原有的 `.github/workflows/release.yml`（`workflow_dispatch` 手动跑也行）会把
  Android（按 ABI 分包 + 用 `ANDROID_KEY_*` secret 正式签名）、iOS、macOS、Windows、Linux 全出，
  需要先在仓库配置 4 个 Android 签名 secret。

流程：`改代码 → git push → Actions 点一次 Run workflow → 下载两个 artifact`。

### 签名身份的两个硬限制（务必知悉）

1. **官方 APK 的签名私钥在上游作者手里**（证书 `CN=HGhub, O=HGhub`），我们没有也拿不到。
   自己出的包只能用 debug 签名或你自己的 keystore，**无法覆盖安装官方版**，装前要先卸载。
   想长期自维护，就自己生成一个 keystore，把它 base64 后存成 `ANDROID_KEY_BASE64` 等 4 个 secret，
   之后所有自出包都用同一签名，就能互相覆盖升级。
2. **iOS 同理**：未签名 IPA 靠 TrollStore / 自签工具安装；要真机直装或上架，必须有 Apple
   开发者账号（`tauri.conf.json` 的 `bundle.iOS.developmentTeam` 换成真实 Team ID）。

## 方式一：有 Mac（最直接）

在 Mac 上（Xcode 命令行工具已装，`xcode-select -p` 有输出）：

```bash
# 1. 基础环境：Node 22+ / pnpm 10+ / Rust
corepack enable
pnpm install

# 2. 初始化 iOS Xcode 工程（生成 src-tauri/gen/apple）
pnpm tauri ios init --ci

# 3. 构建未签名 IPA
bash scripts/build-ios-unsigned.sh 1.2.3
# 产物：artifacts/HGhub_1.2.3_ios.ipa
```

仓库里这套脚本已经处理了几个关键坑：

- `tauri ios build --open --ci` 的 options server 必须存活（脚本后台起、轮询 server-addr 文件）；
- 必须用 `xcodebuild -configuration release`（Tauri 生成的是小写 `release`，直接传 `Release` 会静默退化成 debug）；
- 打包前会 `strings` 检查二进制里有没有 `localhost:1420`，防止把开发版当生产包发出去。

未签名 IPA 的安装方式：**TrollStore（巨魔）**直接装；或用 AltStore / SideStore / Sideloadly 用个人 Apple ID 自签；或导入轻松签（ESign）/ 牛蛙 / Feather / 全能签。

## 方式二：没有 Mac，用 GitHub Actions 的 macOS 机器（免费）

**首选 `.github/workflows/mobile.yml` 的 `ios` job**：三端一起出、只上传 Artifact、不发 Release，
完整操作与踩坑记录见 [`docs/github-actions-build.md`](./github-actions-build.md)。

另有一个只出 iOS 的 `.github/workflows/build-ios.yml`（tag `v*-ios` 触发、会写 Release），
它仍用 `macos-latest`，同样会遇到下面说的 arm64 容量问题。以 `mobile.yml` 为例，产出未签名 IPA 的步骤是：

1. 代码推到 `wytang5203/huangguo798` 的 `main`（本目录已是 git 仓库，直接 `git push`）；
2. 打开仓库 **Actions → Build All (Windows + APK + IPA) → Run workflow**（`workflow_dispatch` 手动触发）；
3. 跑完在 **Artifacts** 下载 `ios-unsigned`（里面是 `HGhub_<版本>_ios.ipa`），
   或用 `docs/github-actions-build.md` 第五节里的 PowerShell 脚本直接拉到 `dist-ci\`。

该 job 的步骤与方式一基本一致：版本号对齐 → `pnpm install` → `tauri ios init --ci` → 用 PlistBuddy 写入横竖屏方向与 ATS 配置 → `scripts/build-ios-unsigned.sh` → 校验二进制 → 上传产物。

## 两端产物对照

| 平台 | 本机（Windows）能否构建 | 产物 | 签名状态 |
| :--- | :--- | :--- | :--- |
| Android | ✅ 能（已出包） | `dist-android/HGHub_arm64_debug.apk`（27.6 MB） | Android Debug key，可直接侧载 |
| iOS | ❌ 不能（需 macOS） | `artifacts/HGhub_<ver>_ios.ipa` | 未签名，用 TrollStore / 自签工具安装 |

## 频道（分类）与官网同步 —— 对 iOS 同样生效

「分类页动态跟随官网频道导航」这个改动（`api_categories` 命令 + `Category.tsx` 动态渲染 +
410/404 自动隐藏）**是 Android / iOS 共用代码**：

- Rust 后端 `src-tauri/src/lines.rs` 的 `public_categories()` / `parse_nav_channels()`，
  命令 `src-tauri/src/api.rs` 的 `api_categories`；
- 前端 `src/pages/Category.tsx`（两端都是同一份 React 源码打包进各自容器）。

iOS 的构建链路 `pnpm tauri ios build`（或 `scripts/build-ios-unsigned.sh`）会**先跑
`beforeBuildCommand`（`pnpm build` 打包前端 `dist/`）再交叉编译 Rust 编进
`libHGhub.dylib`**，所以上面两处改动会被同一次构建打进 `.ipa`，与 APK 同源同步。

> **注意**：`dist-mobile/HGhub_1.2.3_ios.ipa` 是上游官方 v1.2.3 的包（**不含**本次"与官网同步"
> 改动）。要拿到该功能的 iOS 包，必须走「方式一」或「方式二」用**当前这份源码**重新出 IPA——
> 本机 Windows 出不了，只能在 macOS / GitHub Actions（`mobile.yml` 的 ios job）里构建。
> 出包后，iOS 分类页行为与 Android 完全一致：显示官网当前频道，官网删栏目自动隐藏对应入口。

## 如果要正式上架 / 有开发者证书

- iOS：在 Mac 上把 `tauri.conf.json` 的 `bundle.iOS.developmentTeam` 换成真实 Team ID，用 Xcode 配好证书后走 `xcodebuild archive` + `-exportArchive` 出签名 IPA；或用 `tauri ios build` 直接带上签名配置。
- Android：`src-tauri/gen/android/app/build.gradle.kts` 里加 `signingConfigs`（自建 keystore），再跑
  `gradlew assembleRelease -x rustBuildArmDebug -x rustBuildArm64Debug -x rustBuildX86Debug -x rustBuildX86_64Debug`。

# 三端出包与下载（GitHub Actions · 运维手册）

本文件记录**唯一推荐**的出包路径：`.github/workflows/mobile.yml`（名为 `Build All (Windows + APK + IPA)`）。
它只上传 Artifact、**不发 Release**，三个包来自同一个 commit，避免「安卓是新的、桌面还是旧的」。

> 区别提醒：`release.yml`(tag `v*-all`)、`release-windows.yml`(tag `v*-win`)、`build-ios.yml`(tag `v*-ios`)
> 是**发布型**流程，会写 GitHub Release。日常自用出包不要碰它们。

---

## 一、一句话流程

```
改代码 → git push main → Actions 里 Run workflow → 等三个 job 全绿 → 下载 3 个 artifact → 解压到 dist-ci/ → 装包
```

## 二、怎么触发

**网页**：仓库 → Actions → `Build All (Windows + APK + IPA)` → `Run workflow`（Branch 选 `main`）。

**命令行 / API**（需要带 `repo` 权限的 fine-grained PAT）：

```bash
curl -X POST \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/wytang5203/huangguo798/actions/workflows/mobile.yml/dispatches \
  -d '{"ref":"main"}'
```

触发后查最新一次运行：

```bash
curl -s -H "Authorization: Bearer $GITHUB_TOKEN" \
  "https://api.github.com/repos/wytang5203/huangguo798/actions/workflows/mobile.yml/runs?per_page=1"
```

> ⚠️ workflow 里写了 `concurrency: cancel-in-progress: true`。
> **连着点两次会取消前一次**，看到 `cancelled` 先确认是不是自己重复触发了。

## 三、三个 job 与产物

| job 名 | runner | Artifact | 里面的文件 | 体积 | 签名 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `Android APK (debug, arm64)` | `ubuntu-latest` | `android-debug` | `黄果短剧_<ver>_arm64_debug.apk` | ~28 MB | Android Debug（`CN=Android Debug`） |
| `iOS IPA (unsigned)` | `macos-15-intel` | `ios-unsigned` | `HGhub_<ver>_ios.ipa` | ~3.6 MB | 未签名（TrollStore / 自签） |
| `Windows x64 (setup + portable)` | `windows-latest` | `windows-x64` | `黄果短剧_<ver>_x64-setup.exe`、`.exe.sig`、`黄果短剧_<ver>_x64-portable.zip` | ~2.4 / ~3 MB | NSIS + 更新签名 |

三端版本号都取自 `src-tauri/tauri.conf.json` 的 `version`。

**装包注意**：

- Android debug 签名与历史 release 包（`CN=HGhub`）**不能互相覆盖**，装前先卸载旧版；
- iOS 未签名包只能 TrollStore / AltStore / 轻松签 等自签安装；
- Windows 的 `.sig` 必须和 `setup.exe` 一起发布，否则应用内自动更新校验失败。

## 四、已知坑（都是真踩过的）

### 1. iOS job 跑 15 分钟变 `cancelled` —— 不是代码错，是没抢到 runner

现象：iOS job 一直 `in_progress`/`queued`，15 分钟后 `cancelled`，日志基本为空。

查注解确认（`check_run_url` 从 `.../actions/runs/<run_id>/jobs` 里取）：

```bash
curl -s -H "Authorization: Bearer $GITHUB_TOKEN" \
  "https://api.github.com/repos/wytang5203/huangguo798/check-runs/<check_run_id>/annotations"
```

```
failure | The job was not acquired by Runner of type hosted even after multiple attempts
notice  | Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.
```

原因：`macos-latest` 已指向 **arm64** 运行器，容量长期紧张，排队超时就被 GitHub 丢掉。

处理：iOS job 固定用 **`macos-15-intel`**（x86_64）。`scripts/build-ios-unsigned.sh` 里是
`xcodebuild -sdk iphoneos -destination 'generic/platform=iOS'`，不缺省指定 arch，
**Intel 机器上照样交叉编译出 arm64 真机包**，产物与 arm64 runner 一致。

还可以直接重跑失败 job，不用整条重来：

```bash
curl -X POST -H "Authorization: Bearer $GITHUB_TOKEN" \
  "https://api.github.com/repos/wytang5203/huangguo798/actions/runs/<run_id>/rerun-failed-jobs"
```

### 2. 看到 `cancelled` / 失败，先分类再动手

| 判断 | 依据 | 处理 |
| :--- | :--- | :--- |
| 抢不到 runner | annotation 含 `not acquired by Runner` | 重跑 / 换 runner 标签 |
| 自己重复触发 | 同 workflow 有新的 run 在跑 | 无需处理，等新的 |
| 真编译失败 | job 的 `steps` 里某步 `failure` | 看该步日志 |
| 步骤数为 0 | job 还没真正开始（排队阶段就挂了） | 一定是 runner 层问题 |

### 3. 版本号要改三处

```
package.json                       "version"
src-tauri/tauri.conf.json          "version"
src-tauri/Cargo.toml               version
```

只改一处 → 三个包里混着两个版本号，应用内「检查更新」会认为已是最新（Windows updater 比对 `tauri.conf.json`）。

### 4. Artifact 下载需要 token，且会 302 跳转

`GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip` 先返回 **302**，
真实地址在 `pipelines.actions.githubusercontent.com`，**带 token 请求该地址会失败**。
PowerShell 要用 `HttpWebRequest` + `AllowAutoRedirect=false` 手动取 `Location` 再下载（见下节脚本）。

### 5. Secrets 清单（缺了不会红，但包是残的）

| Secret | 作用 | 缺失后果 |
| :--- | :--- | :--- |
| `HG_LICENSE_CODES_B64` | 激活码表（base64；超过 ~27KB 需 gzip 后再 base64，workflow 会自动识别 gzip） | 打出**没人能激活**的包 |
| `ANDROID_DEBUG_KEYSTORE_B64` | 固定 debug keystore | 每次 CI 签名都不同，**装不上覆盖旧版** |
| `TAURI_SIGNING_PRIVATE_KEY` / `_PASSWORD` | Windows 更新签名 | 不生成 `.sig`，自动更新失效 |

更新码表（本机 `licenses/codes.txt` 为唯一真源，改完重新出包才生效）：

```powershell
# 一次性准备（libsodium-wrappers 只装到临时目录，不动项目依赖）
npm i --prefix "$env:TEMP\nacl" libsodium-wrappers
# 之后每次改完码表跑这条：自动判断是否 gzip、加密并写入 secret
$env:NODE_PATH = "$env:TEMP\nacl\node_modules"
node scripts\push-codes-secret.cjs
```

码表 ≤ 27KB 时是 `base64(原文)`；超过则自动 `base64(gzip(原文))`（GitHub 单个 secret 加密后上限 48KB），
`mobile.yml` 两种都能识别。手工版：`[Convert]::ToBase64String([IO.File]::ReadAllBytes('licenses\codes.txt'))` 再粘贴到 Secret。

### 6. 网络

本机访问 GitHub API / 下载 artifact 走代理 `127.0.0.1:7890`；
`git push` 同理（`git -c http.proxy=http://127.0.0.1:7890 push`）。

## 五、下载产物到本地（Windows / PowerShell）

产物固定落在 `C:\HGhub-main\dist-ci\`（已在 `.gitignore` 里，不会被提交）。
**只有这一个目录**，不要再用别的名字（每次下载会先清空，只保留最新一套，避免新旧包混在一起）。

一键下载（推荐）：

```powershell
# 最新一次 Build All 的产物 → dist-ci\
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fetch-artifacts.ps1

# 指定某次 run；job 还没跑完就等（默认最多 45 分钟）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fetch-artifacts.ps1 -RunId 47511982451 -Wait
```

脚本从 Windows 凭据库读 git 的 GitHub token（不打印明文），下载 artifact 后解压并删掉中间 zip。

下面是手工步骤（想看原理时对照）：

```powershell
# 1) 从 Windows 凭据库读 git 的 GitHub token（不打印明文）
$sig = @'
using System; using System.Runtime.InteropServices;
public class WC {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public IntPtr TargetName; public IntPtr Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public IntPtr TargetAlias; public string UserName;
  }
}
'@
Add-Type -TypeDefinition $sig
$ptr = [IntPtr]::Zero
[void][WC]::CredRead('git:https://github.com', 1, 0, [ref]$ptr)
$c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][WC+CREDENTIAL])
$b = New-Object byte[] $c.CredentialBlobSize
[Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $b, 0, $c.CredentialBlobSize)
$tok = [Text.Encoding]::Unicode.GetString($b)     # 凭据库是 UTF-16LE
$px  = New-Object Net.WebProxy('http://127.0.0.1:7890')

# 2) 取某次 run 的 artifacts
$run = 47185964451
$a = Invoke-RestMethod -Headers @{Authorization = "Bearer $tok"} -Proxy $px `
     -Uri "https://api.github.com/repos/wytang5203/huangguo798/actions/runs/$run/artifacts"
$a.artifacts | Format-Table id, name, @{n='MB';e={[math]::Round($_.size_in_bytes/1MB,1)}}

# 3) 下载 + 解压
$out = 'C:\HGhub-main\dist-ci'
New-Item -ItemType Directory -Force -Path $out | Out-Null
foreach ($it in $a.artifacts) {
  $req = [Net.HttpWebRequest]::Create("https://api.github.com/repos/wytang5203/huangguo798/actions/artifacts/$($it.id)/zip")
  $req.AllowAutoRedirect = $false
  $req.Proxy = $px
  $req.Headers.Add('Authorization', "Bearer $tok")
  try { $resp = $req.GetResponse() } catch [Net.WebException] { $resp = $_.Exception.Response }
  $loc = $resp.Headers['Location']; $resp.Close()
  if (-not $loc) { "no location: $($it.name)"; continue }

  $zip  = Join-Path $out "$($it.name).zip"
  $r2   = [Net.HttpWebRequest]::Create($loc); $r2.Proxy = $px; $r2.Timeout = 600000
  $s    = $r2.GetResponse(); $fs = [IO.File]::Create($zip)
  $s.GetResponseStream().CopyTo($fs); $fs.Close(); $s.Close()

  $dest = Join-Path $out $it.name
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force
  "ok $($it.name) $([math]::Round((Get-Item $zip).Length/1MB,1))MB"
}
```

结果：

```
dist-ci\windows-x64\黄果短剧_1.2.3_x64-setup.exe
dist-ci\windows-x64\黄果短剧_1.2.3_x64-setup.exe.sig
dist-ci\windows-x64\黄果短剧_1.2.3_x64-portable.zip
dist-ci\android-debug\黄果短剧_1.2.3_arm64_debug.apk
dist-ci\ios-unsigned\HGhub_1.2.3_ios.ipa
```

## 六、2026-12-04 一次完整实操记录（可对照）

| 时间 | 事件 |
| :--- | :--- |
| 03:31 | push `ci(ios): 改用 macos-15-intel`（7fccb13）并 dispatch，run `47185964451` |
| 03:35 | Windows job 成功 |
| 03:37 | Android job 成功 |
| 03:45 | iOS job 成功（arm64 标签前两次分别为 `47179336771`/`47185964451` 之前的 run，均 15 分钟被取消） |
| 03:47 | 三个 artifact 下载解压到 `dist-ci\` |

在此之前用 `macos-latest` 的两次尝试（run `47179336771`）全部 `cancelled`，
注解均为 `job was not acquired by Runner of type hosted`。

## 七、相关文件

| 文件 | 作用 |
| :--- | :--- |
| `.github/workflows/mobile.yml` | 三端出包（本文档描述的流程） |
| `scripts/build-android-ci.sh` | Android：编译 `.so` + strip + gradle 打包 |
| `scripts/build-ios-unsigned.sh` | iOS：保活 options server + `xcodebuild` + 打 Payload |
| `docs/local-android-build.md` | 纯本机（免 Docker/VS）打 APK |
| `docs/local-ios-build.md` | 为什么 Windows 出不了 IPA |

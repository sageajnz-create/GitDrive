# GitDrive

**Use your GitHub like Google Drive** — a native Windows app (Tauri 2 + Rust) with a Google Drive-style layout for managing files in your GitHub repositories.

- Repositories are top-level folders; paths inside a repo are subfolders
- Browse in grid or list view, with breadcrumbs, branch switching, sorting, and search (including GitHub code search)
- Upload files and whole folders by dialog **or drag & drop**, with a transfers panel showing progress
- Files **≥ 25 MB are stored with Git LFS** automatically (LFS Batch API + pointer files + managed `.gitattributes`); smaller files use the Contents API
- Download files, folders as ZIP, or a whole repository archive — LFS files download their real contents
- Preview images and text files inline, with a Drive-style details pane
- Create/delete repositories, create folders, rename (files and folders), delete
- Starred repositories and a Recent list (stored locally), storage summary per account
- **Windows Explorer integration** (Settings toggle): right-click any file/folder → *Upload to GitHub with GitDrive* (uploads land in your last-opened repo/folder, remembered locally), folder-background *Upload files to GitHub…*, and a `gitdrive://repo/owner/name/path` protocol handler. Registering again while the app runs also focuses the existing window (single-instance) instead of opening a second copy. On Windows 11 the classic verbs live under *Show more options*.

## Screenshots

Run the app and sign in (below) — first launch shows the token login screen.

## Getting started

### Prerequisites

- Windows 10/11 with WebView2 (pre-installed on most Windows 11 systems; Tauri installs/bootstraps it for end users via the installer)
- [Rust](https://www.rust-lang.org/tools/install) (stable, MSVC toolchain) and Node.js 18+ for building
- Microsoft Visual Studio C++ Build Tools (for `cargo` linking) — the standard Tauri prerequisites

### Run in development

```bash
npm install
npm run tauri dev
```

### Build the installer / exe

```bash
npm run tauri build
```

Outputs land in `src-tauri/target/release/bundle/` (NSIS installer + MSI) and the standalone `gitdrive.exe` in `src-tauri/target/release/`.

## Sign in

### Recommended: "Continue with GitHub" (OAuth device flow)

Click **Continue with GitHub** on the login screen. GitDrive opens `github.com/login/device` in your browser, shows a short code to enter there (exactly like signing in to GitHub CLI), and polls until you authorize it. Your password is only ever entered on github.com. The resulting OAuth token is validated and stored only in the **Windows credential store** for your user account.

First time only, GitDrive needs a **Client ID** from an OAuth App registered to your GitHub account (the app walks you through it):

1. On GitHub: **Settings → Developer settings → OAuth Apps → New OAuth App**
2. Name `GitDrive`, Homepage URL `http://localhost`, Authorization callback URL `http://localhost` (device flow doesn't use it, but GitHub requires a value)
3. Copy the **Client ID** into GitDrive — that's all it needs. No client secret is used or stored. The same Client ID can be reused on other machines via **Settings → Sign in with GitHub (OAuth)**.

Requested scopes: `repo delete_repo read:user` (`delete_repo` is a separate scope GitHub requires for deleting repositories via the API). Revoke access anytime under GitHub Settings → Applications.

### Alternative: personal access token

Paste a PAT into the login form instead (stored the same way):

1. On GitHub: **Settings → Developer settings → Personal access tokens → Tokens (classic)**, scopes **`repo`** + **`delete_repo`** (the latter only needed to delete repositories from GitDrive)
2. (Fine-grained tokens: grant Contents, Metadata, Administration for create/delete repos, and Code search where available.)

#### Distributing GitDrive: one-click sign-in for your users

End users should never have to create an OAuth App or paste anything. Do this **once**, as the maintainer:

1. Create an OAuth App under your own GitHub account (Settings → Developer settings → OAuth Apps → New OAuth App). Suggested values: name `GitDrive`, homepage your public repo URL (or `http://localhost` until the repo is public), callback URL `http://localhost`.
2. Bake its **Client ID** into the build — either set the environment variable before building:
   ```powershell
   $env:GITDRIVE_OAUTH_CLIENT_ID = "your-client-id"
   npm run tauri build
   ```
   or edit `EMBEDDED_OAUTH_CLIENT_ID` in `src-tauri/src/github.rs`, then rebuild.
3. Ship that build. New users see **Continue with GitHub** → their browser opens github.com → they enter the short code (signing in with password, Google SSO, passkey, or 2FA — whatever their GitHub account uses) → done. No setup, no token pasting.

A Client ID is a public identifier, not a secret — the device flow never uses a client secret, so there is nothing sensitive to protect. A Client ID a user saves in Settings always overrides the built-in one.

## How it works

| Drive idea | GitDrive/GitHub reality |
|---|---|
| Folder | Repository (top level) or a path inside a repo |
| Empty folder | A hidden `.gitkeep` marker file (Git can't store empty directories); GitDrive hides these in listings |
| Upload / rename / delete | Real commits via the GitHub Contents API (folder rename/delete = one commit per file) |
| Large file | ≥ 25 MB → Git LFS Batch API upload, pointer file committed to Git, `.gitattributes` maintained at repo root |
| Download folder | Built client-side as a ZIP from the Git Trees API (files ≥ 200 MB must be downloaded individually) |
| Modified date for files | The Contents API doesn't expose per-file commit dates, so folder listings show “—”; repositories show their real updated date |

## Project layout

```
src/                  Frontend (TypeScript, no framework)
  api.ts              Typed Tauri command wrappers + transfer-progress events
  main.ts             Drive-style UI: shell, grid/list views, details pane, modals, drag & drop
  style.css           Drive-inspired styling
src-tauri/
  src/github.rs       GitHub + Git LFS client and all Tauri commands
  src/storage.rs      Token storage via the Windows credential store (keyring crate)
  src/lib.rs          App builder / command registration
  tauri.conf.json     Window + bundling config
```

## Tech

Tauri 2 · Rust (`reqwest` + rustls, `keyring`, `sha2`, `zip`) · Vite + TypeScript frontend (dialog & opener plugins, native drag-and-drop file paths).

## Platforms

GitDrive is a Tauri 2 app, so the same codebase targets desktop and mobile. Native installers are built by GitHub Actions (`.github/workflows/release.yml`, on `v*` tags or manual dispatch); nothing is cross-compiled from the wrong OS.

| Platform | Artifact | Notes |
|---|---|---|
| Windows | NSIS `.exe` + MSI (local builds), MSIX via `packaging/build-msix.ps1` | Explorer context-menu COM server included |
| Linux | `.deb`, `.rpm`, AppImage | Tokens stored in the kernel keyring (per login session — you may need to sign in again after reboot; OAuth flow is one click). Build locally with the dependencies below |
| Android | Signed release APK (aarch64) via CI or `tauri android build` | CI signs with a generated debug key when no keystore secret is set (sideload-installable, ~5 MB); Play Store releases use an upload keystore via `TAURI_ANDROID_SIGNING_*` secrets. Tokens fall back to app-private file storage. Picked files/save destinations arrive as `content://` URIs and are bridged through `tauri-plugin-fs` (staged into the app cache for uploads); folder picking is unsupported by the Android dialog plugin, so upload individual files |
| iOS | Simulator build via CI (macOS runner) | iOS can only be built on macOS with Xcode. Device distribution needs an Apple Developer signing identity/provisioning profile; the simulator build is unsigned |

### Linux (build locally)

```bash
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev patchelf file
npm ci && npm run tauri build   # deb + AppImage (rpm if rpmbuild is installed)
```

### Android (build locally)

Install JDK 17, the Android SDK (platform 34, build-tools) and NDK 26, add the Rust targets, then:

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
npm ci
npm run tauri android init
npm run tauri android build --apk --target aarch64
```

### Android emulator (local test loop)

A Pixel-class AVD (`gitdrive`, Android 14 google_apis x86_64) is set up on the dev box under `%LOCALAPPDATA%\Android\Sdk`, with JDK 17 and the SDK user environment variables (`JAVA_HOME`, `ANDROID_HOME`) already in place. One command boots it (parking the window on the second monitor when present), waits for boot, and optionally installs + launches an APK:

```powershell
.\scripts\android-emulator.ps1 -ApkPath .\path\to\GitDrive-android-arm64.apk
```

Handy adb commands: `adb shell screencap -p /sdcard/s.png` + `adb pull` for screenshots, `adb shell input tap x y` for taps, `adb logcat` for console output (the app also writes `%LOCALAPPDATA%\GitDrive\gitdrive.log` on desktop; on Android its log lives in the app cache).

### iOS (build locally)

On a Mac with Xcode: `npm ci && npm run tauri ios init && npm run tauri ios build --target aarch64-sim` (simulator, unsigned) or `--target aarch64` with your signing identity configured for device builds.

## Limitations (v1)

- Per-file modified dates aren't available from the Contents API.
- Renaming/moving a *non-LFS* file larger than 100 MB in-app is blocked — download, delete, re-upload (LFS files rename by copying the pointer).
- Folder ZIP downloads load each file into memory; very large files are rejected with a message.
- OAuth sign-in uses the device flow with a user-supplied OAuth App Client ID (no embedded credentials); PAT sign-in remains available as an alternative in Settings.

## License

MIT — see `LICENSE` if present, otherwise all rights reserved by the author for now. Replace before publishing.

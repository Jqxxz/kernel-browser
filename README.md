# Kernel – a clean, fast browser

Built on Chromium (via Electron 45 / Chromium 156). Simple, dark design.

## Install
Download `Kernel-win-x64.zip` from **Releases**, unzip it and start `Kernel.exe`.
Kernel updates itself: *Settings → About Kernel → Check for updates*.

## Develop
```
npm install
npm start          # run Kernel from source
npm run dist       # build the app (dist/win-unpacked)
```

## Features
| Area | What it does |
|---|---|
| **Turbo mode** | Instant links (pages preload when you point at a link), preloaded new tab, pre-warmed connections, script cache, 1 GB cache, GPU rasterization, QUIC. |
| **Address bar** | Suggestions from history, bookmarks, open tabs and your search engine. Keywords like `yt`, `g`, `w`, `gh`. Pick the search engine right in the bar. |
| **Tabs** | Pinned tabs, tab search (Ctrl+Shift+A), private tabs, memory saver (inactive tabs go to sleep). |
| **New tab** | Clock, your own shortcuts, backgrounds from wallhaven.cc or your own image. |
| **Passwords** | Encrypted with Windows DPAPI. Sign-in popup with “Sign in” / “Fill”, also for two-step logins. |
| **Import** | Passwords, bookmarks, history and shortcuts directly from Brave, Chrome, Edge, Opera, Vivaldi and Firefox. CSV/HTML as a fallback. |
| **Extensions** | Install from the Chrome Web Store (via electron-chrome-extensions). |
| **Ad blocker** | Ghostery engine with EasyList, EasyPrivacy, uBlock lists and cookie banner filters. Per-site exceptions. |
| **Downloads & media** | Turbo downloads over several connections, download videos/images from any page, yt-dlp for YouTube & co. |
| **More** | Default browser registration, screenshot, picture in picture, page translation, one-click updates. |

## Structure
```
src/main/      main process (tabs, network, storage, import, extensions, updates)
src/preload/   bridges for the UI, web pages and the suggestion window
src/ui/        tab bar, address bar, side panel, suggestion window
src/pages/     kernel://newtab, kernel://settings, kernel://history, error page
```
Data is stored in `%APPDATA%\Kernel`.

## Limits
- DRM streams (Netflix, Disney+, Spotify) can't be downloaded.
- Not every Chrome extension works fully.

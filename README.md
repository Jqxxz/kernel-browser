# Kernel – schlichter, schneller Browser

Basiert auf Chromium (über Electron 45 / Chromium 156). Schlichtes, dunkles Design.

## Installieren
Unter **Releases** die Datei `Kernel-win-x64.zip` laden, entpacken und `Kernel.exe` starten.
Neue Versionen holt Kernel selbst: *Einstellungen → Über Kernel → Nach Updates suchen*.

## Entwickeln
```
npm install
npm start          # Kernel aus dem Quellcode starten
npm run dist       # App bauen (dist/win-unpacked)
```

## Funktionen
| Bereich | Was es kann |
|---|---|
| **Turbo-Modus** | Sofort-Links (Seiten laden beim Zeigen auf Links vor), vorgeladener neuer Tab, vorgewärmte Verbindungen, Skript-Cache, 1 GB Cache, GPU-Rasterung, QUIC. |
| **Adressleiste** | Vorschläge aus Verlauf, Lesezeichen, offenen Tabs und der Suchmaschine. Kürzel wie `yt`, `g`, `w`, `gh`. Suchmaschine direkt wählbar. |
| **Tabs** | Angeheftete Tabs, Tab-Suche (Strg+Umschalt+A), private Tabs, RAM-Sparer (inaktive Tabs schlafen). |
| **Neuer Tab** | Uhr, eigene Kacheln, Hintergründe von wallhaven.cc oder eigenes Bild. |
| **Passwörter** | Verschlüsselt mit Windows DPAPI. Anmelde-Popup mit „Anmelden“ / „Ausfüllen“, auch für zweistufige Logins. |
| **Import** | Passwörter, Lesezeichen, Verlauf und Kacheln direkt aus Brave, Chrome, Edge, Opera, Vivaldi und Firefox. CSV/HTML als Ausweg. |
| **Erweiterungen** | Aus dem Chrome Web Store installierbar (über electron-chrome-extensions). |
| **Werbeblocker** | Ghostery-Engine mit EasyList, EasyPrivacy, uBlock-Listen und Cookie-Banner-Filter. Ausnahmen pro Seite. |
| **Downloads & Medien** | Turbo-Downloads mit mehreren Verbindungen, Videos/Bilder jeder Seite laden, yt-dlp für YouTube & Co. |
| **Sonstiges** | Standardbrowser-Registrierung, Screenshot, Bild-in-Bild, Seite übersetzen, Updates per Knopfdruck. |

## Struktur
```
src/main/      Hauptprozess (Tabs, Netzwerk, Speicher, Import, Erweiterungen, Updates)
src/preload/   Brücken für Oberfläche, Webseiten und das Vorschlagsfenster
src/ui/        Tab-Leiste, Adressleiste, Seitenpanel, Vorschlagsfenster
src/pages/     kernel://newtab, kernel://settings, kernel://history, Fehlerseite
```
Daten liegen in `%APPDATA%\Kernel`.

## Grenzen
- DRM-Streams (Netflix, Disney+, Spotify) lassen sich nicht herunterladen.
- Nicht alle Chrome-Erweiterungen laufen vollständig.

# Khepri: Architektur

> **Khepri** ist der ägyptische Skarabäus-Gott, der die Sonne Bild für Bild über den Himmel rollt. Er steht für Werden und Bewegung.
> Ziel ist ein Open-Source-Framework für programmatische Videos unter Apache 2.0, das reproduzierbar, schnell und **sicher ab Werk** ist.

Stand: 09.12.2026.

---

## 0. Rechtliche Leitplanken

- **Codecs:** FFmpeg läuft als eigener Prozess und wird nicht gelinkt; das gepinnte statische Build (GPL) wird separat mit vollständigem Quellcode veröffentlicht. Kein fdk-aac. Patentfragen zu H.264/HEVC/AAC dokumentieren wir offen.

---

## 1. Ausgangslage

Wer Videos aus Web-Code rendert, kämpft typischerweise mit denselben Problemen:

- **Keine erzwungene Reproduzierbarkeit:** Uhren, Timer, Zufall und CSS-Animationen laufen auf Echtzeit; dasselbe Projekt ergibt auf zwei Rechnern unterschiedliche Bilder.
- **Stille Fehler:** Fehlende Assets oder Timeouts erzeugen leere oder falsche Bilder statt eines Abbruchs.
- **Schwache Sicherheit:** Browser-Sandbox abgeschaltet, Netzwerk beim Rendern offen, lokale Server ohne Token, Downloads ohne Hash-Prüfung, Telemetrie.
- **Große, schwer prüfbare Abhängigkeitsbäume** und Lizenzbedingungen, die den Einsatz einschränken.

Khepri setzt genau hier an.

---

## 2. Leitprinzipien für Khepri

1. **Rein und streng:** Ein Bild ist eine reine Funktion `(Komposition, Props, Assets, t) → Pixel`. Der Kern ruft nie `play()` auf, sondern immer nur `seek(t)`.
2. **Laut scheitern statt still:** Jeder Verstoß gegen die Reproduzierbarkeit wird zur Laufzeit erkannt und mit genauer Fundstelle gemeldet.
3. **Sicher ab Werk:** Sandbox, Netzwerk-Sperre und Integritätsprüfungen sind immer an. Lockerungen sind nur ausdrücklich möglich und werden protokolliert.
4. **Ein Laufzeitkern:** Studio, Player und Renderer verwenden dieselbe Laufzeit, abgesichert über einen Bundle-Hash.
5. **Kleiner, prüfbarer Kern:** Der Kern soll unter 15.000 Zeilen bleiben, alles andere sind Plugins.
6. **Offen:** Apache 2.0, keine Telemetrie (höchstens Opt-in), keine Lizenzprüfung, keine Bindung an einen Anbieter.

---

## 3. Architektur

> **Entscheidung (09.12.2026): TypeScript-SDK plus Rust-Engine.**
> Alles, was im Browser läuft oder womit Nutzer Videos schreiben (Kern-API, Adapter, Laufzeit, Player, Studio-Oberfläche), ist **TypeScript** und wird über npm verteilt.
> Alles, was außerhalb des Browsers passiert, also CDP-Steuerung, Aufnahme, Kodierung, Audio, Medien, Sandbox, Netzwerk-Sperre, Asset-Server und Cloud-Abschnitte, steckt in der **Rust-Engine `khepri-engine`**.
> Sie wird als signierte Binärdatei pro Plattform über npm ausgeliefert (Muster wie bei esbuild und Biome: `@khepri-video/cli` plus `@khepri-video/engine-<os>-<arch>`).
> Gründe: Speichersicherheit beim Medien-Parsing, Selbst-Sandboxing (seccomp/Landlock), eine prüfbare Binärdatei statt Hunderter npm-Pakete, Shared Memory ohne Kopie, direkte Anbindung an Takumi, wgpu und Vello.

**Rust-Crates (Workspace `engine/`):**

| Crate | Aufgabe |
|---|---|
| `khepri-time` | Rationale Zeit, Bildraster, Zeitkurven (geteilt mit TS über ein gemeinsames Testkorpus) |
| `khepri-cdp` | Schlanker CDP-Client (WebSocket und Pipe), Auto-Attach für alle Frames und Worker, `beginFrame` |
| `khepri-browser` | `BrowserDriver`-Trait: `ChromeShell` (Standard, gepinnt, Hash-geprüft), `ExternalCdp` (nur Capture und Vorschau), später `Takumi` (ohne Browser) |
| `khepri-sandbox` | Netzwerk-Sperre, Asset-Manifest, SSRF-Filter, Asset-Server (nur Loopback, Token), Linux seccomp/Landlock |
| `khepri-encode` | Encoder-Backends (FFmpeg-Prozess mit Format-Whitelist, später libav und Hardware), Muxing, Farb-Tags |
| `khepri-audio` | Offline-Mix, Lautstärke-Kurven, Ducking, Lautheit nach EBU R128 |
| `khepri-render` | Orchestrierung: Plan → Worker → Aufnahme → Kodierung, Erkennung statischer Bilder, Verify |
| `khepri-cli` | Binärdatei `khepri` (`render`, `verify`, `capture`, `studio`, `check`) |

### 3.0 BrowserOS und externe Browser

- **BrowserOS** (Chromium-Fork, AGPL-3.0) wird nur **über offene Schnittstellen** angesprochen (CDP und MCP). Wir liefern es nicht mit und übernehmen keinen Code, damit Khepri Apache 2.0 bleibt.
- **Agent steuert Khepri:** Der MCP-Server von `@khepri-video/agent` und WebMCP im Studio funktionieren mit jedem MCP-Client, also BrowserOS, Claude Code, Cursor und so weiter.
- **`khepri capture --browser <cdp-url>`:** Website-zu-Video über einen vorhandenen Browser (BrowserOS, Chrome, Edge), zum Beispiel für Demos eingeloggter Web-Apps.
  - Der Modus führt **niemals Vorlagen-Code** aus.
  - Er zeigt eine deutliche Warnung bei Profilen mit Logins.
  - Er ist strikt vom normalen Rendern getrennt.
- **Normales Rendern läuft nie in einem Profil mit Logins**, sondern immer in einem gepinnten, frischen `chrome-headless-shell`. Das ist eine Sicherheitsregel und dient der Reproduzierbarkeit.

```
┌──────────────────────────── Autoren-Schicht ─────────────────────────────┐
│  @khepri-video/react     @khepri-video/html (data-* + GSAP/CSS/WAAPI)   @khepri-video/vanilla │
│  @khepri-video/lottie    @khepri-video/rive    @khepri-video/three    @khepri-video/canvas          │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │  Adapter-Vertrag: prepare() · seek(t) · ready()
┌───────────────────────────────▼──────────────────────────────────────────┐
│  @khepri-video/core: Timeline-Modell, rationale Zeit, Sequenzen, Schema,       │
│               hold()/release(), Zufall pro Aufrufstelle, spring/interpolate│
├──────────────────────────────────────────────────────────────────────────┤
│  @khepri-video/runtime (im Browser): virtuelle Uhr für alle Frames UND Worker, │
│               Determinismus-Wächter, Media-Decoder (WebCodecs)            │
└───────────────────────────────┬──────────────────────────────────────────┘
                                │  Frame-Vertrag: frame(t) → RGBA-Puffer
┌───────────────────────────────▼──────────────────────────────────────────┐
│  @khepri-video/renderer   Capture-Backends (austauschbar):                     │
│    1. chrome-shell + beginFrame (Linux, „Gold“)                          │
│    2. Chrome-Screenshot + virtuelle Uhr (macOS/Windows)                  │
│    3. Canvas/WebGPU → VideoFrame (ohne Kopie, keine Screenshots)         │
│    4. Takumi (Rust, ohne Browser) für einfache Vorlagen                  │
│  Encoder: Mediabunny/WebCodecs · System/LGPL-FFmpeg · NVENC/VideoToolbox │
│  Audio: eigener Offline-Graph → PCM → Lautheit nach EBU R128             │
├──────────────────────────────────────────────────────────────────────────┤
│  @khepri-video/sandbox   Netzwerk-Sperre, Asset-Manifest, CSP, Prozess-        │
│                    isolierung, optional gVisor/Firecracker               │
├──────────────────────────────────────────────────────────────────────────┤
│  @khepri-video/cloud     Inhaltsadressierte Pläne, Abschnitte mit geschlossener│
│                    GOP, Zusammenfügen per Copy, inkrementeller Cache,    │
│                    Treiber für Lokal / K8s / Lambda / Cloud Run          │
├──────────────────────────────────────────────────────────────────────────┤
│  @khepri-video/studio    Vorschau auf separatem Origin, Token, nur 127.0.0.1   │
│  @khepri-video/player    Web Component + React-Wrapper                         │
│  @khepri-video/agent     MCP-Server, Skills, `khepri check`, Timeline-JSON/OTIO│
└──────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Kern (`@khepri-video/core`)

- **Zeit als rationale Zahl:** Intern werden Bildnummer und fps als Bruch geführt (z. B. 30000/1001 für 29,97). Dadurch gibt es keine Gleitkomma-Drift, und Bruchteile eines Bildes sind exakt möglich, etwa für Bewegungsunschärfe.
- **Komposition:** `defineComposition({ id, schema, fps, duration, size, render })`.
  - `size` kann ein **Format-Set** sein (`["9:16", "1:1", "16:9"]`). Damit wird eine Komposition **responsiv** für mehrere Seitenverhältnisse, mit Safe-Area-Variablen.
- **Schema:** basiert auf **Standard Schema** und funktioniert so mit Zod, Valibot, ArkType oder JSON Schema. Daraus entstehen automatisch Formulare im Studio und Tool-Beschreibungen für KI-Agents.
- **Sequenzen:** `Sequence`, `Series`, `Loop`, `Freeze`, `TimeRemap` (Zeitkurven, z. B. Slow Motion) und relative Starts (`after("intro", 0.5)`).
- **Bereitschaft:** `hold(label, { timeout, retries })` und `release()`. Läuft ein Timeout ab, bricht das Rendern **hart ab** (keine stillen Fehlbilder) und nennt alle offenen Labels.
- **Zufall:** `random(key)` ist pro Render geseedet und pro Aufrufstelle stabil. Das ist unabhängig davon, welcher Worker welches Bild rendert.
- **Animation:** `interpolate`, `spring` (geschlossen gelöst, als Funktion von t), Easing-Bibliothek, `stagger`, Text-Splitting nach Graphem, Wort und Zeile.

### 3.2 Adapter

Jeder Adapter erfüllt denselben Vertrag: `prepare()`, `seek(t)` und `ready(): Promise`.

- **React:** Die Zeit kommt aus dem Kontext (`useTime()` / `useFrame()`). Hooks und npm-Ökosystem funktionieren normal.
- **HTML:** `data-*`-Attribute **mit einem typisierten Manifest**. Animationen in GSAP, CSS und WAAPI werden pausiert und vorgespult.
- **Vanilla/Canvas/Three:** `render(ctx, t)` wird explizit aufgerufen. Three bekommt einen fertigen `seek`-Hook statt nur eines Events.
- **Lottie und Rive:** `goToAndStop` bzw. eine Zustandsmaschine, die deterministisch vorgespult wird.

### 3.3 Laufzeit und erzwungene Reproduzierbarkeit (Alleinstellungsmerkmal Nr. 1)

- Die **virtuelle Uhr** wird per CDP eingespielt (`Page.addScriptToEvaluateOnNewDocument` plus `Target.setAutoAttach` für **alle** iframes, Dedicated, Shared und Service Worker sowie Worklets) und nicht als Text ins HTML. Sie ersetzt:
  - `Date`, `performance.now`, `requestAnimationFrame`, Timer, `requestVideoFrameCallback`;
  - `AudioContext.currentTime` (virtueller `OfflineAudioContext`);
  - `document.timeline.currentTime`.
- **Determinismus-Wächter:** Die Laufzeit protokolliert verbotene Quellen, zum Beispiel ungeseedetes `crypto`, `fetch` außerhalb des Manifests oder Sprünge der Systemuhr, und **bricht mit Stacktrace ab**.
- **Doppel-Render-Probe** (`khepri verify`): Stichprobenbilder werden zweimal in zufälliger Reihenfolge und in getrennten Prozessen gerendert, die Hashes müssen übereinstimmen. Das läuft in CI und optional vor jedem Cloud-Rendern.
- **Schriften:** werden eingebettet und per Hash fixiert, mit festgelegtem Hinting und sRGB- bzw. Farbraum-Profil.

### 3.4 Renderer

- **Verlustfrei als Standard:** rohes RGBA bzw. BGRA oder PNG. Kein JPEG-Zwischenschritt, sofern man ihn nicht ausdrücklich will (`--fast-preview`).
- **Kein Kopieren:**
  - Canvas- und WebGPU-Inhalte gehen als `VideoFrame` direkt in WebCodecs.
  - Für DOM-Inhalte wird ein Shared-Memory-Pfad in einem **eigenen**, offen gebauten Chrome-Patch geprüft (langfristig). Kurzfristig nutzen wir `beginFrame`.
  - Wo verfügbar, wird HTML-in-Canvas (`drawElementImage`) hinter einem Adapter genutzt.
- **Statische Bilder erkennen:** Der Damage-Hinweis von `beginFrame` sagt, ob sich etwas geändert hat. Zusätzlich wird ein Hash verglichen, unveränderte Bilder werden nicht neu kodiert.
- **Encoder:** Erkennung von Hardware-Encodern, **Protokoll, welcher Encoder tatsächlich lief**, und ein Profil-System:
  - Formate: H.264, HEVC, AV1, VP9 mit Alpha, ProRes 422/4444, GIF, APNG, PNG-Sequenzen.
- **Farbmanagement:** Arbeitsfarbraum pro Komposition (Rec.709, Display P3, Rec.2020 mit PQ oder HLG). Farb-Tags werden explizit in den Container geschrieben, LUT-Durchgang in linearem Licht, Effekt-Tests im HDR-Modus.
- **Bewegungsunschärfe:** Pro Bild werden N Teilbilder über den Verschlusswinkel gerendert und auf der GPU in linearem Licht gemittelt. Das ist dank der rationalen Zeit praktisch gratis.

### 3.5 Medien und Audio

- **Ein einziger Medienpfad:** WebCodecs dekodiert nur benötigte Bereiche (Range-Requests), mit einem Bild-Cache pro Asset und gemeinsamem Decoder für alle Worker. Ein nativer Fallback (FFmpeg) läuft hinter derselben API. Es gibt kein Laden ganzer Dateien und keine JPEG-Flut.
- **Audio** wird **getrennt vom Bild** in einem Offline-Graphen gemischt:
  - Lautstärke-Kurven und Fades;
  - Ducking, berechnet aus der Hüllkurve der Sprachspur (deterministisch und in der Vorschau sichtbar);
  - Lautheits-Normalisierung in zwei Durchläufen (-14 LUFS für Social Media, -23 LUFS nach EBU R128).
  - Das Audio wird einmal als PCM gerendert. Dadurch entstehen beim Aneinanderhängen keine AAC-Lücken.
- **Untertitel als Daten:** Ein Caption-JSON speichert Wörter mit Start und Ende in ms sowie Konfidenz. Erzeugt wird es mit whisper.cpp (überall) oder WhisperX (präzise). Fertige Bausteine stellen animierte Untertitel dar.

### 3.6 Sandbox und Sicherheit (Alleinstellungsmerkmal Nr. 2)

| Bedrohung | Maßnahme in Khepri (standardmäßig an) |
|---|---|
| Renderer-Exploit durch fremde Vorlage | Chrome-**Sandbox an**, Site-Isolation an. Wo nicht möglich, Abbruch mit Erklärung statt stillem Abschalten. Für mehrere Mandanten: gVisor oder Firecracker als Treiber |
| SSRF und Datenabfluss | **Netzwerk komplett gesperrt.** Nur Assets aus einem **inhaltsadressierten Manifest** (SHA-256) werden ausgeliefert. Der Downloader prüft nach DNS-Auflösung die IP-Adresse (keine privaten oder Metadaten-Adressen) und begrenzt Redirects. `connect-src 'none'` per CSP, Permissions-Policy |
| Lokale Dienste und Studio | Bindung nur an `127.0.0.1`, zufälliges Sitzungstoken, Host-Allowlist (Schutz vor DNS-Rebinding), **Vorschau auf separatem Origin**, keine gespiegelte CORS-Origin |
| Bösartige Medien | FFmpeg-Format-Whitelist, kein `lavfi`/`concat`/Netzwerk-Demuxer, Zeit- und Größenlimits, Dekodieren in einem eigenen Prozess |
| Manipulierte Binärdateien | Chrome und FFmpeg werden **per Hash und Sigstore-Signatur geprüft**, Abbruch bei Abweichung |
| Lieferkette | Keine `postinstall`-Skripte, npm Trusted Publishing (OIDC), SLSA-Level-3-Nachweise, CycloneDX-SBOM, Mindestalter für Abhängigkeiten, Abhängigkeiten auf ein Minimum beschränkt |
| Cloud | Least-Privilege-IAM pro Render, **private Ausgaben**, keine ACL-Fallbacks, Images selbst aus Quellcode gebaut |
| Privatsphäre | **Keine Telemetrie** (höchstens Opt-in), keine Lizenzprüfung |

### 3.7 Verteiltes Rendern (`@khepri-video/cloud`)

- **Plan:** inhaltsadressiert. Der Schlüssel ergibt sich aus Code, Props, **Asset-Bytes**, Renderer-Version und Bildbereich.
- **Inkrementeller Cache:** Nach einer kleinen Änderung werden nur betroffene Abschnitte neu gerendert; der Schlüssel ist der Inhalt, nicht der Pfad.
- **Abschnitte:**
  - Bildbereiche werden nach gemessenen Kosten gewichtet und mit geschlossener GOP kodiert;
  - langsame Abschnitte werden **parallel ein zweites Mal gestartet**, das schnellere Ergebnis zählt;
  - zusammengefügt wird per Copy, bei S3 mit einem Moov-Stitch auf dem Server.
- **Treiber:** lokal mit mehreren Prozessen, Kubernetes-Jobs, AWS Lambda/Step Functions, Cloud Run, alle mit **demselben Protokoll**. GPU-Instanzen für 3D und HDR.

### 3.8 Studio, Player und KI-Kit

- **Studio:**
  - Timeline, Keyframe-Editor, Formulare aus dem Schema, Safe-Area-Overlays für TikTok, Reels und Shorts;
  - Vorschau mehrerer Formate nebeneinander;
  - Bearbeitungen über AST mit Round-Trip-Tests, damit nie Code verändert wird, den man nicht angefasst hat.
- **Player:** Web Component `<khepri-player>` plus React-Wrapper, dieselbe Laufzeit wie beim Rendern.
- **Timeline-JSON** als Austauschformat mit **Export und Import nach OpenTimelineIO**. Dadurch ist der Weg zurück in Premiere, Avid und andere Schnittprogramme möglich.
- **Agent-Kit:**
  - MCP-Server und WebMCP-Steuerung des Studios, modulare Skills, Baustein-Registry;
  - **`khepri check`**: Geometrie-Lint (Überlauf, Überlappung, Safe Area), Kontrastprüfung, Prüfung der Reproduzierbarkeit und optional ein Vision-Modell, das Stichprobenbilder prüft und Korrekturen als JSON zurückgibt.

---

## 4. Was Khepri auszeichnet

| Bereich | **Khepri** |
|---|---|
| Lizenz | **Apache 2.0**, keine Lizenzprüfung |
| Autorenmodell | **React, HTML, Vanilla** (weitere Adapter möglich) |
| Reproduzierbarkeit | **Virtuelle Uhr per CDP, auch in Web Workern; Wächter und Doppel-Render-Probe (`khepri verify`)** |
| Fehlerverhalten | **Laut, mit Fundstelle** |
| Aufnahmequalität | **Verlustfrei** |
| Typisierte Props | **Standard Schema, auch für HTML** |
| Mehrere Formate | **Responsive Kompositionen** |
| Bewegungsunschärfe | **Ja, mit rationaler Zeit** |
| Chrome-Sandbox | **Immer an oder Abbruch** |
| Netzwerk beim Rendern | **Gesperrt, nur Dateien aus dem Bundle** |
| Studio-Absicherung | **Loopback, Token, separater Origin** |
| Verteilt | **Ein Protokoll, inkrementeller Cache, Kubernetes mit gehärteten Pods** |
| Telemetrie | **Keine** |

---

## 5. Fahrplan

| Phase | Inhalt | Ergebnis |
|---|---|---|
| **M0: Gerüst** ✅ | pnpm-Monorepo, TypeScript, Vitest, Lint, CI mit SBOM und Provenance, Apache-2.0, CONTRIBUTING, SECURITY.md | Leeres, sauberes Repo |
| **M1: „Hello Khepri“** ✅ (09.12.2026) | `core` (Zeit, Komposition, Sequenzen, Schema), `vanilla`-Adapter, Renderer mit Chrome-Screenshot (PNG) → FFmpeg → MP4, CLI `khepri render` | Erstes MP4 aus Code |
| **M2: Reproduzierbarkeit** ✅ (09.12.2026, ohne `beginFrame`) | Virtuelle CDP-Uhr inklusive Worker, Wächter, `khepri verify`, `beginFrame`-Backend auf Linux, Erkennung statischer Bilder | Alleinstellungsmerkmal Nr. 1 |
| **M3: Adapter und Medien** ✅ (09.12.2026) | React- und HTML/GSAP-Adapter, WebCodecs-Mediapfad, Audio-Graph und Lautheit, Schriften einbetten | Echte Videos mit Ton |
| **M4: Sicherheit** ✅ (09.12.2026; Sandbox, Netzwerk und Hashes seit M1/M2) | Netzwerk-Sperre und Manifest, Sandbox-Pflicht, Hash-Prüfung der Binärdateien, Studio v0 (Loopback, Token, separater Origin), Player | Alleinstellungsmerkmal Nr. 2 |
| **M5: Profi-Funktionen** ✅ (09.12.2026; LUT und HDR-Auslieferung 10.12.2026) | Bewegungsunschärfe, responsive Formate, Farbmanagement und HDR, Shader-Übergänge, Untertitel | Qualitätssprung |
| **M6: Skalierung und KI** ✅ (10.12.2026; OTIO und Kubernetes-Treiber 10.12.2026; Lambda bewusst nicht, siehe cloud/README.md) | `khepri cloud render` (Kubernetes), inkrementeller Cache, MCP und Skills, `khepri check`, OTIO | Produktionsreif |
| **M7: Veröffentlichung** ✅ (10.12.2026) | Öffentliches Repo, `npm create khepri`, Claude-Code-Plugin, vorgebaute Engines, gepinntes statisches FFmpeg (GPL, eigener Prozess), npm Trusted Publishing mit Provenance, signierte Build-Nachweise und SBOMs, Sicherheitsprüfungen in CI | Einfach installierbar (`npm create khepri`) |
| **M8: Windows nativ** ✅ (10.12.2026, v0.3.0) | CDP-Pipe über vererbte Handles (`--remote-debugging-io-pipes`), Windows-Engine, FFmpeg per mingw-w64, Windows-Ende-zu-Ende-Test in CI | Windows x64 ohne WSL |
| **M9: Web Worker** ✅ (10.12.2026) | Uhr in Dedicated Workern, Gleichschritt und Ruhepunkt pro Bild, feste Zustellreihenfolge, OffscreenCanvas, `?worker`-Importe | Rechenintensive Kompositionen |

## 5a. Erkenntnisse aus der Umsetzung

### Chrome-Paint-Zustand hängt von der Vorgeschichte ab (gefunden in M2)

`khepri verify` hat gezeigt: Dasselbe Bild hat in Chrome **andere Pixel**, je nachdem, welche Bilder vorher gerendert wurden.

- **Beispiel:** Ein Text mit `text-shadow`, dessen `opacity` in früheren Bildern animiert war, weicht später um 1/255 ab, in einem Bereich von etwa 800 Pixeln.
- **Reproduzierbar ohne Khepri:** Der Effekt tritt in reinem Chrome auf, mit und ohne GPU und unabhängig von `--disable-partial-raster`.
- **Folgen:** Jedes Chrome-basierte Werkzeug, das Abschnitte ohne Vorgeschichte rendert (Lambda-Abschnitte, parallele Worker), erzeugt dadurch potenziell Nähte.

**Lösung in Khepri (seit M3):** Vor jeder Aufnahme nimmt die Uhr das ganze Dokument kurz aus dem Rendering (`display: none` auf `<html>`) und setzt es wieder ein.
- Chrome verwirft damit den gesamten historischen Paint- und Compositor-Zustand, auch den von Kind-Ebenen. Jedes Bild ist pixelgleich mit einem frischen Render.
- CSS-Animationen werden dabei neu erzeugt. Deshalb verfolgt die Uhr Startzeiten über (Element, Animationsname) bzw. (Element, Transition-Eigenschaft) statt über die Objekt-Identität und synchronisiert sie nach dem Reset.
- Kosten: etwa 18 % Tempo (Hello-Beispiel). Das ist ein Optimierungskandidat.
- In M2 genügte `will-change: transform` auf `<html>`. Das versagt aber, sobald eine *Kind*-Ebene skaliert war: Chrome behält deren Raster-Maßstab und schneidet z. B. Glyphen-Überhänge ab (gefunden mit dem GSAP-Beispiel).

### Weitere Funde aus M3

- **Bild-Dekodier-Timing:** `<img>` in abgerundeten Containern wurde je nach Dekodier-Zeitpunkt unterschiedlich kompositiert, mit Kanten-Abweichungen bis 41/255.
  - Behoben durch `--run-all-compositor-stages-before-draw`, `--disable-checker-imaging` und `--disable-image-animation-resync`.
  - Zusätzlich zeichnen Videobilder in ein `<canvas>`, nach vollständigem `createImageBitmap()`. Seitdem gab es 8 von 8 grüne `verify`-Läufe.
- **GSAP:** Die *globale* Timeline darf nicht direkt gespult werden. Kind-Timelines starten minimal nach 0, beim Zurückspulen fehlt dann der `from()`-Startzustand. Der HTML-Adapter übernimmt deshalb alles mit `gsap.exportRoot()` in eine pausierte Timeline, spielt sie einmal durch (initialisiert alle Tweens in Timeline-Reihenfolge) und spult nur diese.
- **Audio-Sicherheit:** `apad` ohne Begrenzung erzeugt unendlich viel Stille. Ein Testlauf schrieb in 10 Minuten eine nominell 1,27 TB große WAV-Datei. Jetzt gilt `apad=whole_dur` plus `-t` als harte Obergrenze, mit Regressionstest.
- Reproduktion: `docs/experiments/paint-history.mjs`.

### Erzwungene Reproduzierbarkeit (Stand M2)

| Quelle | Behandlung |
|---|---|
| `Date`, `performance.now` | Filmzeit, feste Epoche 2000-01-01Z |
| `setTimeout`/`setInterval`/rAF | Virtuelle Warteschlangen, von der Engine pro Bild weitergeschaltet |
| `Math.random`, `crypto.getRandomValues`/`randomUUID` | Geseedet (`--seed`), pro Bild neu geseedet, dadurch unabhängig von Reihenfolge und Parallelität |
| CSS-Animationen/-Transitions, WAAPI | Pausiert, `currentTime` = Filmzeit (Start bei t = 0, wenn beim Laden vorhanden) |
| Timer aus dem Setup, die beim Start noch laufen | **Fehler** (würden auf Echtzeit weiterlaufen) |
| Dedicated Worker | Dieselbe Uhr, vor dem ersten Worker-Skript eingespielt; Gleichschritt mit der Seite, feste Zustellreihenfolge, Ruhepunkt vor jeder Aufnahme (siehe unten) |
| Shared/Service Worker, verschachtelte Worker, Worker nach dem Setup | **Fehler** (siehe unten) |
| Netzwerk außerhalb des Bundles | Blockiert und gemeldet |
| Schriften | `@khepri-video/fonts` (Inter 4.1 eingebettet), `loadFont()` für eigene Schriften |
| Asynchrone Assets | `hold()`/`withHold()`, bei Timeout Fehler mit Label |
| Paint-Vorgeschichte | Pro Bild zurückgesetzt (siehe oben) |
| Bewiesen durch | `khepri verify`: zwei frische Browser, entgegengesetzte Reihenfolge, dazu eine Wiederholung, Pixel-Hash-Vergleich |

**Noch offen:** `beginFrame` (nur Linux), `AudioContext` in der Seite, iframes mit eigener Uhr, Schutz vor System-Schriften (Lint), schnellerer Video-Decoder (aktuell ein FFmpeg-Prozess pro Bild).

### Web Worker (Stand M9)

**Einspielen der Uhr:** `Target.setAutoAttach` mit `waitForDebuggerOnStart` hält jeden Dedicated Worker vor seinem ersten Skript an.
- `Runtime.evaluate` funktioniert in diesem Zustand nicht (der Aufruf hängt, bis der Worker läuft). Deshalb setzt die Engine einen Instrumentierungs-Haltepunkt (`Debugger.setInstrumentationBreakpoint`, `beforeScriptExecution`), lässt den Worker laufen und spielt `runtime/clock.js` beim ersten Halt ein. `Debugger.disable` löst den Haltepunkt und setzt fort.
- Das gilt auch für Modul-Worker (Halt vor dem ersten ausgewerteten Modul) und für `blob:`-Worker.
- Netzwerk: Worker-Skripte, `importScripts()` und `fetch()` im Worker laufen über die `Fetch`-Abfangung der Seite (`Fetch.enable` gibt es auf Worker-Sitzungen nicht). Fremde Adressen werden blockiert und gemeldet. JS-Antworten tragen dieselbe CSP wie Dokumente, weil Worker ihre CSP aus der eigenen Antwort nehmen. Abgedeckt durch `engine/crates/khepri-render/tests/workers.rs`.

**Gleichschritt:** Die Seite steuert die Worker über Kontrollnachrichten auf dem normalen `postMessage`-Kanal (FIFO).
- Pro Bild: `frame` (Worker-Timer bis zur Filmzeit, rAF, Neu-Seeden mit `worker:<n>:frame:<f>`), dann Ruhepunkt, dann `render()`, dann wieder Ruhepunkt, dann Aufnahme.
- Ein Timer, der *jetzt* fällig ist (`setTimeout(f, 0)`), läuft im Worker sofort, wenn er frei ist, und immer vor der nächsten Nachricht. rAF ist im Worker immer virtuell.

**Ruhepunkt (Quiescence):** Die Seite schickt jedem Worker eine Probe.
- Wegen FIFO beweist die Antwort, dass alle früheren Nachrichten behandelt sind. Die Antwort enthält Zähler (gesendet/empfangen), ausgeführte Timer und offene asynchrone Arbeit.
- Verfolgt werden `fetch`, `createImageBitmap`, `WebAssembly.*`, Body-Lesen, `convertToBlob`, `FontFace.load`, `img.decode`, `crypto.subtle`, `scheduler` und lokale `MessageChannel`s (z. B. Reacts Scheduler).
- Fertig ist ein Bild erst, wenn zwei Runden hintereinander ausgeglichen, untätig und unverändert sind. Ohne Ruhe nach 12 s oder 10 000 Runden gibt es einen Fehler mit dem Grund (z. B. Ping-Pong ohne Ende, „busy“, offene Arbeit).

**Feste Zustellreihenfolge:** Nachrichten von Workern hält die Seite zurück und stellt sie erst zu, wenn *alle* Worker untätig sind, sortiert nach Worker (Erzeugungsreihenfolge).
- Ohne das hinge die Reihenfolge zwischen zwei Workern vom Thread-Timing ab.
- `terminate()` lässt den Worker die bereits gesendeten Nachrichten abarbeiten und schließt ihn dann. Was danach noch kommt, wird verworfen.

**OffscreenCanvas:** `transferControlToOffscreen()` liefert ein eigenständiges `OffscreenCanvas`, die Seite behält das `<canvas>` (Kontext `bitmaprenderer`).
- Nach dem Ruhepunkt holt die Seite per `createImageBitmap` einen Schnappschuss aus dem Worker und zeigt ihn an.
- Grund: Ein echter Platzhalter bekommt seine Bilder asynchron am Haupt-Thread vorbei. Die Aufnahme könnte dann ein altes Bild zeigen.

**Abgelehnt, mit präziser Fehlermeldung:**

| Muster | Grund |
|---|---|
| Worker, die erst beim Rendern entstehen | Ihr Top-Level-Code liefe außerhalb der Filmzeit. Worker gehören ins Setup. |
| Verschachtelte Worker | Nicht gesteuert |
| `MessagePort` zwischen Seite und Worker, `BroadcastChannel` im Worker | Getrennte Kanäle haben keine feste Reihenfolge. `BroadcastChannel` erreicht außerdem andere Seiten des Renders. |
| Setup-Timer im Worker, die beim Start noch laufen | Liefen auf Echtzeit weiter (wie in der Seite) |
| Worker-Skript nicht im Bundle | Ladefehler wird gemeldet |
| SharedWorker | Wird von allen Seiten eines Renders geteilt, parallele Seiten sähen sich gegenseitig |
| Service Worker | Überlebt die Seite und fängt Anfragen ab |

**Vertrag wie bei der Seite:** Ein Worker muss seine Ausgabe aus der Zeit bzw. dem Bild ableiten, die ihm die Seite schickt, nicht aus der Zahl früherer Nachrichten.
- Zustand, der von der Vorgeschichte abhängt, lässt sich prinzipiell nicht erkennen, bevor man ihn vergleicht. `khepri verify` (umgekehrte Reihenfolge, Wiederholung) deckt ihn auf. Dafür gibt es einen Test.
- Nicht verfolgt werden dynamisches `import()` und IndexedDB nach dem Setup sowie Wettläufe *innerhalb* eines Workers zwischen eigener asynchroner Arbeit und eingehenden Nachrichten.
- `SharedArrayBuffer` gibt es nicht, weil die Seite nicht cross-origin-isoliert ist.
- Die Vorschau (Player, Studio) spielt die Uhr nicht in Worker ein. Dort laufen sie auf Echtzeit.

**Bündeln:** `import url from './sim.worker.ts?worker'` baut den Worker als eigenes Skript (IIFE, klassisch oder als Modul nutzbar) und liefert seine URL. Beispiel: `examples/worker/` (Julia-Menge im Worker plus Orbit-Animation in einem übergebenen Canvas). Es ist bei 1 und 4 Seiten bildgleich.

**Nebenfund:** `ctx.imageSmoothingQuality = 'high'` beim Hochskalieren mit `drawImage` wich in `verify` um 1/255 in ein bis zwei Pixeln ab, die Standardqualität nicht. Das Beispiel nutzt deshalb die Standardqualität.

### Medien und Audio (Stand M3)

| Thema | Umsetzung |
|---|---|
| Video | Die Engine dekodiert mit FFmpeg (`/__khepri/video-frame`, nur Bundle-Dateien, Format- und Protokoll-Whitelist). Die Seite zeichnet ins `<canvas>`. Bildgenau geprüft mit einem Zähler-Clip. |
| Audio | Wird deklariert (`audio()`, `<Audio>`, `<audio>`, Video-Ton) und offline gemischt (`amix normalize=0`, Fades, Trim, Offsets). Partielle Renderings werden korrekt verschoben. |
| Lautheit | Zwei Durchläufe `loudnorm` (linear), Standard −14 LUFS / −1 dBTP, `--loudness -23` für EBU R128 Broadcast, `off` möglich |
| Determinismus | Das komplette MP4 inklusive Ton ist mit 1 und 8 Tabs bit-identisch (React- und HTML-Beispiel) |

### Studio und Player (M4)

- **`<khepri-player>`** (`@khepri-video/player`): eine Web Component, die eine Player-Bundle-Komposition im iframe abspielt.
  - Sie skaliert auf die verfügbare Fläche, hat Play/Pause, Scrubbing und Loop.
  - Bilder werden verworfen statt zu verzögern.
  - Der Ton läuft synchron über WebAudio nach Audio-Manifest. Er ist nur eine Vorschau, der Render mischt exakt.
- **Bridge** (`runtime/bridge.js`): Sie nimmt nur Befehle vom einbettenden Fenster an und zeichnet Bilder über **dieselbe** `runtime/clock.js`, die die Engine einspielt. Die Pixel in der Vorschau entsprechen damit dem Render.
- **`khepri bundle --player`:** erzeugt statisch hostbare Bundles für den Player, mit Props über `?props=`.
- **`khepri studio <entry>`:**
  - Live-Neuladen bei Dateiänderungen, Scrubbing per Tastatur, Props-Editor und Build-Fehler direkt in der Oberfläche.
  - Videobilder kommen über `khepri media-frame`, mit exakt derselben Dekodier-Semantik wie beim Render.
  - Sicherheitsmodell: siehe SECURITY.md §3, abgedeckt durch 7 Angriffs-Tests.

### Profi-Funktionen (M5)

| Funktion | Umsetzung |
|---|---|
| Formate | H.264-MP4, ProRes 4444 (Alpha, 12 Bit), VP9-WebM (Alpha), GIF (eigene Palette), PNG-Sequenz plus `audio.wav`. Das Format ergibt sich aus der Dateiendung oder aus `--format`. |
| Transparenz | `--transparent` macht den Seitenhintergrund durchsichtig. Formate ohne Alpha werden abgelehnt. |
| Bewegungsunschärfe | `--motion-blur N --shutter DEG`: N Unterbilder über den offenen Verschluss, gemittelt in linearem Licht mit vormultipliziertem Alpha. Adapter bekommen `subframe`, React gebrochene Bildnummern. |
| Responsiv | `--size 9:16`, Index oder `all` rendert eine Komposition in allen angebotenen Formaten (`out-9x16.mp4` …). |
| Untertitel | SRT/VTT/whisper.cpp-JSON, `paginate()` (TikTok-Stil), `wordStates()` (Karaoke), Export nach SRT/VTT, `<Captions>` für React, `.srt`/`.vtt` als Text importierbar |
| Übergänge | `fade`, `slide`, `wipe`, `zoom` und `iris` als reine Funktionen, `<TransitionSeries>` für React |
| LUT | `--lut look.cube`: Die Engine liest und prüft die Adobe/Resolve-`.cube`-Datei selbst (`LUT_3D_SIZE` 2–65, höchstens 32 MiB, nur endliche Zahlen, unbekannte Schlüsselwörter und 1D-LUTs werden abgelehnt) und wendet sie tetraedrisch interpoliert auf das sRGB-Bild an. Der Pfad landet nie in einem FFmpeg-Filtergraphen; über MCP muss die Datei im Projekt liegen (auch nach Auflösen von Symlinks). Abweichend von 3.4 läuft die LUT im sRGB-kodierten Raum, weil Looks aus Schnittprogrammen so exportiert werden. |
| HDR-Auslieferung | `--hdr pq` / `--hdr hlg`: BT.2020, 10 Bit, korrekt getaggt. Ehrlich gesagt ist das SDR-Inhalt im HDR-Container, denn Chrome zeichnet nur 8-Bit-sRGB. Nach ITU-R BT.2408 wird linearisiert, von BT.709 nach BT.2020 umgerechnet und mit PQ (Referenzweiß 203 cd/m²) oder HLG (Referenzweiß 75 %, inverse OOTF für 1000 cd/m²) kodiert, in Rust auf Rohbildern (16 Bit an FFmpeg, kein zscale nötig). PQ bekommt Mastering-Display- und MaxCLL/MaxFALL-Metadaten. Formate: ProRes 4444, VP9 Profil 2, H.264 High 10. |
| Offen | Echtes HDR (Inhalte heller als SDR-Weiß), Arbeitsfarbraum pro Komposition (Display P3), Shader-Übergänge (WebGL), automatische Transkription |

### Skalierung und KI (M6)

| Funktion | Umsetzung |
|---|---|
| Segment-Protokoll | `--segment` schreibt ein reines Video-Segment plus `.json` (fps, Bereich, Größe, Audio-Manifest). `khepri concat` prüft lückenlose Bereiche, fügt per Stream-Copy zusammen und mischt den Ton einmal. Funktioniert über Maschinen hinweg und ist die Grundlage für jeden Cloud-Treiber. |
| Lokal verteilt | `--chunks N`: N Browser rendern parallel und werden danach zusammengefügt. React-Beispiel: 2,8 s statt 5,1 s. |
| Cache | `--cache DIR`: Segmente unter SHA-256 über jedes Bundle-Byte, Props, Optionen, Engine- und Chrome-Version. Identische Renderings dauern 0,5 s, geänderte Props treffen den Cache nicht. |
| Layout-Prüfung | `khepri check` misst das gerenderte DOM: Text außerhalb des Bildes oder abgeschnitten (Fehler, wenn statisch und voll sichtbar; Warnung bei Bewegung oder Ausblendung, erkannt über das vorherige Bild), zu kleine Schrift, Safe-Areas bei 9:16. `--json`, `--strict`, Exit 1 bei Fehlern. |
| Agents | `khepri mcp` (siehe `docs/MCP.md`): info, frame (als Bild), check, verify, render. Nur innerhalb des Workspace. |
| OpenTimelineIO | `render --otio [datei.otio]` (MCP: `otio`/`otioOutput`) schreibt nach dem Render eine Timeline (Timeline.1/Stack.1/Track.1/Clip.2): Videospur mit der gerenderten Datei (bzw. `ImageSequenceReference` bei PNG), Audiospuren mit jedem genutzten Clip (Quelle, In-Punkt, Versatz, Dauer per ffprobe begrenzt; Lautstärke und Fades als Metadaten), benannte Sequenzen (`<Sequence name>`, `data-name`, `markSequence`) als Stack-Marker, Untertitel (`<Captions>`, `markCaptions`) als Clip-Marker. Ganze Bildzahlen bei der Kompositions-Bildrate, sortierte Schlüssel, nur relative URLs; die Audioquellen werden nach `<datei>.otio.media/` kopiert, weil das Bundle temporär ist. Geprüft mit der offiziellen OTIO-Bibliothek (0.18.1). |
| Offen | Treiber für AWS Lambda, Kubernetes und Cloud Run (das Protokoll steht, Zugangsdaten zum Testen fehlen), Prüfung durch Vision-Modelle innerhalb von `check` |

## 6. Offene Entscheidungen

1. ~~Laufzeit~~ → **entschieden:** Rust-Engine plus TypeScript-SDK (Node 22+ für SDK und Tooling).
2. ~~Chrome-Steuerung~~ → **entschieden:** eigener schlanker CDP-Client in Rust (`khepri-cdp`).
3. **npm-Scope:** ✅ `@khepri-video/*` gehört dem Projekt (das Paket `khepri` ohne Scope gehört jemand anderem; deshalb nie `npx khepri` außerhalb eines Projekts).
4. **Bundler für React- und TS-Kompositionen:** esbuild (minimal) oder Vite (Studio mit HMR). *Empfehlung: esbuild im Renderer, Vite im Studio.*

## 7. Quellen (Auswahl)

- Chrome Headless und beginFrame: https://groups.google.com/a/chromium.org/g/headless-dev/c/WgNE0CAlx-8 · https://chromedevtools.github.io/devtools-protocol/tot/HeadlessExperimental
- Mediabunny: https://mediabunny.dev/ · Takumi: https://github.com/kane50613/takumi · skia-canvas: https://github.com/samizdatco/skia-canvas
- HTML-in-Canvas: https://developer.chrome.com/blog/html-in-canvas-ot-changes
- Lautheit: https://github.com/slhck/ffmpeg-normalize
- Sandboxing: https://deno.com/blog/introducing-deno-sandbox · https://semgrep.dev/blog/2023/discontinuation-of-node-vm2
- Lieferkette: https://github.blog/security/supply-chain-security/our-plan-for-a-more-secure-npm-supply-chain/
- OpenTimelineIO: https://github.com/AcademySoftwareFoundation/OpenTimelineIO

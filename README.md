# NES Emulator (JavaScript)

Ein NES-Emulator, der komplett im Browser läuft. Kein Build-Schritt, keine
Abhängigkeiten, kein Server: die Seite funktioniert direkt per Doppelklick.

## Starten

1. Den Ordner herunterladen bzw. das Repository klonen.
2. `index.html` im Browser öffnen (Doppelklick genügt).
3. Über **Load ROM** (oder per Drag & Drop einer `.nes`- bzw. `.fds`-Datei auf die Seite) ein Spiel laden.

Die ROM-Dateien sind **nicht** enthalten. Du musst deine eigenen, legal erworbenen
`.nes`-Dateien mitbringen.

## Steuerung

### Tastatur

| Taste        | Funktion              |
|--------------|-----------------------|
| Pfeiltasten  | D-Pad                 |
| `Z` / `X`    | B / A                 |
| `Enter`      | Start                 |
| `Shift`      | Select                |
| `P`          | Pause / Weiter        |
| `R`          | Reset                 |
| `M`          | Stummschalten         |
| `F`          | Vollbild              |
| `F2`         | Spielstand im gewählten Slot speichern |
| `F4`         | Spielstand aus dem gewählten Slot laden |
| `,` / `.`    | Spielstand-Slot wechseln |
| `Tab` (halten) | Schnellvorlauf      |
| `V`          | Schnellvorlauf an / aus |
| Rücktaste (halten) | Zurückspulen    |

Doppelklick auf das Bild schaltet ebenfalls in den Vollbildmodus um. Alle Tasten sind
Standardbelegungen und lassen sich unter **OPTIONEN → Steuerung** ändern.

Für **Spieler 2** (Controller 2) gibt es eigene Tasten, die sich nicht mit Spieler 1 überschneiden:

| Taste        | Funktion (Spieler 2)  |
|--------------|-----------------------|
| `I` / `J` / `K` / `L` | D-Pad hoch / links / runter / rechts |
| `G` / `H`    | B / A                 |
| `T`          | Start                 |
| `Y`          | Select                |

### Gamepad (Standard-Mapping, z. B. Xbox-Controller)

| Eingabe                 | NES         |
|-------------------------|-------------|
| Button 0 (A)            | A           |
| Button 2 (X)            | B           |
| Button 8 / 9 (Back / Start) | Select / Start |
| D-Pad oder linker Stick | D-Pad       |
| RB / LB                 | Schnellvorlauf / Zurückspulen |

Links und rechts bzw. oben und unten gleichzeitig werden nie gemeldet.

Der **erste** angeschlossene Gamepad steuert Spieler 1, der **zweite** Spieler 2.
Ein Spieler ohne eigenen Gamepad kann weiterhin die Tastatur benutzen. Die Touch-Bedienung
steuert immer nur Spieler 1.

### Touch

Auf dem Smartphone erscheinen die Bedienelemente unter dem Bild. Mehrere Finger
funktionieren gleichzeitig (z. B. D-Pad und A).

## Funktionen

- **Speed unabhängig von der Bildwiederholrate:** Das Spiel läuft mit der Bildrate seiner
  Region (NTSC: 60,1 Bilder/s, PAL: 50 Bilder/s), auch auf 120-Hz- oder 144-Hz-Monitoren.
  Die aktuelle Geschwindigkeit wird im Statusbereich angezeigt.
- **Region (NTSC / PAL):** Über den Button **REGION** im Bereich SYSTEM wird die Region
  umgeschaltet: `AUTO` → `NTSC` → `PAL` → `AUTO`. Bei `AUTO` wird die Region des Spiels
  automatisch erkannt. Eine feste Wahl wird pro Spiel im Browser gespeichert und beim nächsten
  Laden des Spiels wieder verwendet. Wird die Region während eines laufenden Spiels geändert,
  wirkt sie sofort; das Spiel startet dabei neu bzw. wird zurückgesetzt.
- **Spielstände pro Spiel:** Jedes ROM bekommt seinen eigenen Speicherplatz (Hash der
  ROM-Datei) mit acht Slots. Ein Spielstand eines anderen Spiels wird nicht geladen. Der frühere
  einzelne Spielstand wird zu Slot 1.
- **Export und Import:** Spielstände lassen sich als `.nesstate`-Datei exportieren und wieder
  importieren (auch per Drag & Drop); der Import prüft, ob die Datei zum geladenen Spiel gehört.
  Battery Saves gibt es als `.sav` (Rohdaten, mit anderen Emulatoren austauschbar), beschriebene
  FDS-Disketten als `.fds`.
- **Frei belegbare Steuerung:** Tasten und Gamepad-Knöpfe werden unter **OPTIONEN → Steuerung**
  belegt (Feld anklicken, Taste drücken; `Entf` löscht, `Esc` bricht ab). Die Belegung wird im
  Browser gespeichert. Der linke Stick wirkt immer als D-Pad.
- **Schnellvorlauf und Zurückspulen:** Schnellvorlauf mit 2x bis MAX, Zurückspulen bis 120 s
  (Standard 30 s, abschaltbar), einstellbar unter **OPTIONEN → Ton & Tempo**. Beides läuft ohne Ton.
- **Anzeigeoptionen:** quadratische oder TV-Pixel (8:7), ganzzahlige Skalierung, Glättung,
  Scanlines, Overscan ausblenden. Dazu ein Lautstärkeregler.
- **Batteriegespeicherte Spielstände (Battery Saves):** Bei Modulen mit Batterie
  (z. B. The Legend of Zelda) wird der Spielstand im Browser gesichert und beim nächsten Laden wiederhergestellt.
- **Automatische Pause:** Wechselst du den Tab, pausiert das Spiel und läuft beim Zurückkehren weiter.
- **Vollbild**, **Stummschalten** und Anzeige von Fehlermeldungen im Statusbereich.

Unterstützte Mapper: 0 (NROM), 1 (MMC1), 2 (UxROM), 3 (CNROM), 4 (MMC3), 5 (MMC5), 7 (AxROM),
9 (MMC2), 10 (MMC4), 11 (Color Dreams), 19 (Namco 129/163), 20 (Famicom Disk System, `.fds`),
21, 22, 23, 25 (VRC2/VRC4), 24, 26 (VRC6), 34 (BNROM / NINA-001), 66 (GxROM),
69 (Sunsoft FME-7 / 5B), 71 (Camerica), 85 (VRC7), 87, 206 (DxROM / Namco 108).

Dazu kommen aus `js/mappers2.js`: 13, 16 und 159 (Bandai FCG), 18 (Jaleco SS88006), 32 (Irem G-101), 33 und 48
(Taito), 64 (RAMBO-1), 65 (Irem H3001), 67 und 68 (Sunsoft-3/-4), 70, 73 (VRC3), 75 (VRC1), 76, 78, 79, 80, 82, 86,
88, 89, 93, 94, 95, 97, 118 (TxSROM), 119 (TQROM), 140, 152, 154, 180, 184, 185, 210 (Namco 175/340), 232.
Weitere lizenzierte Platinen: 37 und 47 (MMC3-Sammelmodule), 72 und 92 (Jaleco, mit Sprachchip), 77 (Irem), 96 (Oeka
Kids), 153 (Bandai mit Batterie-RAM), 155 (MMC1A), 157 (Bandai Datach) und 207 (Taito X1-005). Bei Datach-Spielen
öffnet **STRICHCODE** eine Eingabe für EAN-13-, EAN-8-, UPC-A- oder UPC-E-Codes, die dem Spiel wie vom Lesegerät zugespielt werden.

Für Homebrew (`js/mappers4.js`): 28 (Action 53), 30 (UNROM 512), 31, 111 (GTROM) und 218 (Magic Floor). Bei 30 und
111 wird selbst beschriebener Flash-Speicher wie ein Battery Save abgelegt (höchstens 16 geänderte 4-KB-Sektoren).

Die Bandai-Platinen speichern in ihr serielles EEPROM (Mapper 16: 24C02 mit 256 Bytes, Mapper 159: X24C01 mit
128 Bytes); der Inhalt wird wie ein Battery Save abgelegt. Der Sprachchip µPD7755C/µPD7756C der Mapper 18 und 86
ist nachgebildet (Ablauf und ADPCM nach MAME). Seine Samples liegen im Chip und nicht in der `.nes`-Datei: über
**SPRACH-ROM** lädst du deinen eigenen Abzug, er wird pro Spiel im Browser gespeichert; ohne ihn bleibt die Sprache
stumm. Diese Mapper sind nur mit synthetischen Tests geprüft.

Bei MMC3 (Mapper 4) ist standardmäßig die Revision MMC3B aktiv. Über das NES-2.0-Submapper
lassen sich die Revisionen MMC3A (Submapper 4) und MMC6 (Submapper 1) wählen.

Die Erweiterungs-Audiokanäle werden wiedergegeben: VRC6 (Mapper 24/26), Sunsoft 5B (Mapper 69,
inklusive Rauschen und Hüllkurve), MMC5 (Mapper 5, Pulskanäle und PCM), Namco 163 (Mapper 19),
VRC7 (Mapper 85) und das Famicom Disk System. Der FM-Kern des VRC7 folgt dem Algorithmus von emu2413
(Tabellen und Hüllkurven-Zählmuster des YM2413). Bei MMC5 wird das gesamte batteriegepufferte PRG-RAM
gesichert (laut NES-2.0-Header, sonst alle 64 KB); ältere 8-KB-Spielstände werden weiter gelesen.

VRC6 unterstützt alle Nametable-Modi aus `$B003` einschließlich Nametables aus dem CHR-ROM. VRC2-Module
ohne PRG-RAM (Mapper 22 sowie 23 mit Submapper 3) haben statt RAM den 1-Bit-Latch bei `$6000`; bei
den Mappern 21, 23 und 25 wählt ein NES-2.0-Submapper die genaue Platine.

**Zeitverhalten:** Der Kern ist zyklusgenau. Jeder Buszugriff der CPU ist ein Zyklus; PPU (auf den Dot),
APU und die Mapper-Hardware (IRQ-Zähler, Zusatz-Audio, FDS-Laufwerk) werden vor jedem Zugriff und vor jeder
Interrupt-Abfrage genau bis zu diesem Zyklus geführt. Die PPU wird Dot für Dot getaktet: Hintergrund- und
Sprite-Fetches an ihren echten Dots, ein Pixel pro Dot, die Sprite-Auswertung als Zustandsautomat mit
`OAMADDR` als Zähler. Die Adressleitung A12 folgt jedem Fetch (MMC3-Zähler), und der MMC5 erkennt Zeilen aus
dem Lesemuster der PPU.

Zwei Eigenheiten echter Konsolen sind unter *Einstellungen → Optionen* wählbar: die **CPU/PPU-Ausrichtung**
(Phase der beiden Taktteiler am gemeinsamen Mastertakt; A ist der Standard und an den Test-ROMs geeicht, bei B
wirken Schreibzugriffe einen Dot später als Lesezugriffe desselben Zyklus) und die **OAM-Korruption** (Rendern
abschalten, während die Sprite-Logik das sekundäre OAM adressiert, überschreibt beim Wiedereinschalten eine
OAM-Zeile mit Zeile 0). Beides ist für Tests und Homebrew gedacht und standardmäßig aus bzw. auf A.

**Cheats:** Game-Genie-Codes (6 oder 8 Buchstaben) und RAM-Codes `AAAA:VV` über **CHEATS**; sie gelten pro Spiel
und stehen nicht in Spielständen.

**Aufnahme:** **F9** speichert das aktuelle Bild als PNG, **F8** nimmt Bild und Ton als WebM auf (wo der Browser
`MediaRecorder` anbietet).

In der mobilen Ansicht liegen Cheats, Debugger, Screenshot, Aufnahme, Strichcode und Sprach-ROM hinter dem Knopf **⋯**.

**Debugger (F6):** Register, Disassembler, Einzelschritt (S), Bildschritt (N), Weiter (C), Breakpoints, Speicheransicht
und PPU-Ansichten (Pattern-Tabellen, Nametables, Paletten, Sprites). Das Spiel bleibt nach dem Schließen pausiert,
bis WEITER oder PAUSE gedrückt wird.

**Netplay:** Zwei Browser spielen direkt miteinander (WebRTC, ohne eigenen Server). Beide laden dieselbe ROM; der
Host erzeugt einen Code, der Gast antwortet mit einem zweiten, beide werden von Hand ausgetauscht. Der Host ist
Spieler 1. Das Spiel läuft im Gleichschritt mit einstellbarer Eingabeverzögerung und wartet, wenn eine Eingabe
fehlt. Während der Sitzung sind Zurückspulen, Schnellvorlauf, Spielstand laden, Cheats, Regionswechsel und
Debugger gesperrt. Ohne TURN-Relay kommt in manchen Netzen keine Verbindung zustande.

Hinweis: Spielstände liegen in der IndexedDB des Browsers (ersatzweise im `localStorage`),
Battery Saves, FDS-Disketten und Einstellungen im `localStorage`. Sie
bleiben nur im selben Browser und Profil erhalten. Browser-Speicher ist begrenzt. Ist er voll, erscheint eine Meldung.

## Famicom Disk System

`.fds`-Images (mit oder ohne fwNES-Header) laufen mit dem FDS-BIOS. Das BIOS ist **nicht** enthalten.
Die BIOS-Datei (8 KB) lädst du einmal über den Button **FDS-BIOS** (Bereich SYSTEM) oder per Drag & Drop;
danach wird sie im Browser gespeichert. Wurde ein FDS-Spiel ohne BIOS geöffnet, startet es, sobald das BIOS geladen ist.
Mit dem Button **DISK** wechselst du die Diskettenseite (`1A` → `1B` → … → `LEER` → wieder `1A`).
Was ein Spiel auf die Diskette schreibt (z. B. Spielstände), wird pro Spiel im Browser gespeichert. FDS-Audio wird wiedergegeben.

## Projektstruktur

```
index.html          Oberfläche (Layout, Bedienelemente, Skript-Einbindung)
css/style.css       Styling, Responsive Layout, Vollbild- und Touch-Regeln
js/palette.js       NES-Farbpalette
js/cpu.js           6502-CPU
js/ppu.js           Grafikeinheit (PPU), erzeugt den Bildpuffer
js/apu.js           Audioeinheit (APU), Web-Audio-Ausgabe
js/mappers.js       Speicher-Mapper (Cartridge-Bankschaltung, PRG-RAM)
js/mappers2.js      Weitere Mapper (siehe oben)
js/mappers3.js      Weitere lizenzierte Platinen (37, 47, 77, 96, 155)
js/mappers4.js      Homebrew-Platinen (28, 30, 31, 111, 218) mit Flash-Speicher
js/controller.js    Controller-Register ($4016/$4017)
js/nes.js           Emulator-Klasse: ROM laden, Speicherbus, Frame-Schritt, Spielstände
js/input.js         Tasten- und Gamepad-Belegung
js/storage.js       Spielstand-Slots (IndexedDB / localStorage), Export und Import
js/rewind.js        Rückspulpuffer (komprimierte Snapshots)
js/dialogs.js       Dialoge für Spielstände und Optionen
js/cheats.js        Game-Genie- und RAM-Codes
js/recorder.js      Screenshot und WebM-Aufnahme
js/debugger.js      Debugger (Disassembler, Breakpoints, Speicher- und PPU-Ansichten)
js/netplay.js       Netplay für zwei Spieler (WebRTC, Gleichschritt)
js/main.js          Browser-Oberfläche: ROM-Laden, Frame-Takt, Eingaben,
                    Spielstände, Battery Saves, Statusmeldungen
tools/headless.js            Testharness ohne Browser (Regression, Benchmark, Frame-Dump)
tools/ui-selftest.js         Selbsttest der Oberflächenlogik (Frame-Takt, Slots, Import, Belegung, Vor-/Rücklauf, Anzeige)
tools/snapshot-selftest.js   Prüft für alle Mapper, dass der schnelle Snapshot-Pfad denselben Zustand liefert wie saveState
tools/mapper-selftest.js     Selbsttest der Mapper (Spezifikationstests, Vergleich mit mappers.orig.js)
tools/expaudio-selftest.js   Selbsttest der Erweiterungs-Audiokanäle (VRC6, Sunsoft 5B) über den echten Audio-Pfad
tools/mmc5-selftest.js       Selbsttest für MMC5 (Bankschaltung, Rendering, Scanline-IRQ, Audio)
tools/n163-vrc7-selftest.js  Selbsttest für Namco 163 (Mapper 19) und VRC7 (Mapper 85)
tools/fds-selftest.js        Selbsttest für das Famicom Disk System (Register, Timer-IRQ, Disk-Format, Audio)
tools/boards-selftest.js     Platinen-Details im ganzen Kern: VRC6-Nametables, VRC2-Latch, MMC5-Battery-RAM/PCM, VRC7-Hüllkurven
tools/mappers2-selftest.js   Selbsttest der Mapper aus js/mappers2.js (Bankschaltung, IRQ-Zeitpunkte, Spielstände)
tools/netplay-selftest.js    Netplay mit zwei echten Kernen über einen Kanal im Speicher
tools/serve.js               Kleiner lokaler Dateiserver zum Ausprobieren (`node tools/serve.js`)
tools/testroms.js            Runner für die öffentliche Test-ROM-Sammlung (PASS / FAIL / ...)
tools/testroms.json          Manifest der Test-ROMs (Erkennungsmethode, Frame-Limits, Ausnahmen)
tools/testroms-baseline.json Gespeicherter Status pro Test-ROM (für `--compare`)
tools/golden.json            Referenz-Hashes für die Regression (`headless.js --check`)
tools/audio-dump.js          Schreibt die Audioausgabe eines ROMs als WAV-Datei und analysiert sie
tools/lib-load.js            Lädt den Kern aus `js/` in einen vm-Kontext mit Fake-DOM (von headless.js und testroms.js genutzt)
tools/README.md              Beschreibung des Testharness
```

## Tests

Voraussetzung: Node.js. Alle Befehle werden im Projektwurzelverzeichnis ausgeführt.

- Oberflächen-Selbsttest (ohne ROM nötig):
  `node tools/ui-selftest.js`
- Mapper-Selbsttest (ohne ROM nötig):
  `node tools/mapper-selftest.js`
- Selbsttest der Erweiterungs-Audiokanäle (ohne ROM nötig):
  `node tools/expaudio-selftest.js`
- MMC5-Selbsttest (ohne ROM nötig):
  `node tools/mmc5-selftest.js`
- Namco-163- und VRC7-Selbsttest (ohne ROM nötig):
  `node tools/n163-vrc7-selftest.js`
- FDS-Selbsttest (ohne ROM nötig; mit `--fds-bios <Datei>` zusätzlich ein End-to-End-Test mit deinem BIOS):
  `node tools/fds-selftest.js`
- Platinen-Selbsttest (VRC6-Nametables, VRC2-Latch, MMC5-Battery-RAM, VRC7-Kern; ohne ROM nötig):
  `node tools/boards-selftest.js`
- Snapshot-Selbsttest für das Zurückspulen (ohne ROM nötig):
  `node tools/snapshot-selftest.js`
- Selbsttest der weiteren Mapper und des Netplay (ohne ROM nötig):
  `node tools/mappers2-selftest.js`, `node tools/mappers3-selftest.js`, `node tools/mappers4-selftest.js` und
  `node tools/netplay-selftest.js`

Die Selbsttests ohne ROM laufen bei jedem Push automatisch (`.github/workflows/ci.yml`).
- Regressionstest gegen gespeicherte Hashes (ROMs liegen im Projektwurzelverzeichnis):
  `node tools/headless.js --check tools/golden.json`
- Test-ROM-Runner (benötigt die Test-ROM-Sammlung, siehe unten):
  `node tools/testroms.js --compare tools/testroms-baseline.json`
- Benchmark:
  `node tools/headless.js --bench`

Werkzeuge, die `.fds`-Dateien laden (`tools/headless.js`, `tools/testroms.js`), brauchen das FDS-BIOS per
`--fds-bios <Datei>` oder Umgebungsvariable `NES_FDS_BIOS`. Ohne BIOS werden FDS-Dateien übersprungen
bzw. als SKIP gemeldet. Das BIOS wird nicht mitgeliefert.

Die Test-ROM-Sammlung wird einmalig in `test-roms/suite` geklont. Der Ordner ist nicht Teil des Repositorys:

```
git clone --depth 1 https://github.com/christopherpow/nes-test-roms test-roms/suite
```

Weitere Optionen der Werkzeuge stehen in `tools/README.md`.

# FK18-pumpe – logging og styring av fellingskjemikalie på Biovac-anlegget

Biovac-renseanlegget doserer FK18 (fellingskjemikalie) med en liten doseringspumpe. Biovac lar pumpa
gå hele overpumpingen (ca. 134–142 s), og det gir alt for mye kjemikalie. Dette prosjektet

1. **måler** hver Biovac-kjøring og hvor lenge pumpa faktisk går (Shelly EM Gen3),
2. **kutter** pumpa etter en valgt tid (Shelly Plus Plug S mellom Biovac-utgangen og pumpa),
3. **viser og styrer** alt fra <https://rolf-wik.no/fk18/> (ikke indeksert, ikke lenket fra forsiden).

![Forhåndsvisning av siden](bilder/fk18-side-forhandsvisning.png)

**Status 17.12.2026:** Systemet kjører i valgt modus mens Rolf er på ferie. Ny vurdering av dose og
kuttetid gjøres etter ferien, ut fra loggen.

---

## Innhold

- [Filer](#filer)
- [Hvordan Biovac doserer](#hvordan-biovac-doserer)
- [Maskinvare og oppkobling](#maskinvare-og-oppkobling)
- [Shelly-scriptet](#shelly-scriptet-shellyfk18_loggerjs)
- [Nettsiden](#nettsiden-webfk18)
- [API](#api-webfk18apiphp)
- [Dose – anslag](#dose--anslag)
- [Hemmeligheter](#hemmeligheter-ikke-i-git)
- [Oppdatere og deploye](#oppdatere-og-deploye)
- [Feilsøking](#feilsøking)
- [Åpne punkter](#åpne-punkter)
- [Historikk](#historikk)

## Filer

| Sti | Hva |
|---|---|
| `shelly/fk18_logger.js` | Scriptet som kjører på Shelly EM Gen3 (script id 1, navn `fk18_logger`). |
| `shelly/fk18_vakt.js` | Lite vaktscript (script id 2) som starter `fk18_logger` igjen hvis det har stoppet. |
| `shelly/arkiv/fk18_pumpe.js` | Første versjon som kuttet via EM-releet. Brukes ikke. |
| `web/fk18/index.html` | Nettsiden: anleggsgrafikk, live-status, tidslinje, døgngraf, tabell, moduser. |
| `web/fk18/api.php` | Tar imot data fra Shelly, lagrer i SQLite (`fk18/data/fk18.sqlite`), leverer til siden. |
| `web/fk18/.htaccess` | Ingen mappelister, `noindex`, nekter `.sqlite/.db/.json/.txt/.md`. |
| `web/fk18/inc/.htaccess` | `Require all denied`, så hemmelighetene ikke kan lastes ned. |
| `web/fk18/inc/*.example.php` | Maler for nøkkel og passord-hash (se [Hemmeligheter](#hemmeligheter-ikke-i-git)). |
| `bilder/` | Skjermbilder. |

---

## Hvordan Biovac doserer

- En løftebryter i anlegget starter en **overpumping** av et fast volum. Samtidig får FK18-utgangen
  strøm, og FK18-pumpa går så lenge utgangen er på.
- Dose per kjøring = *ml FK18 per liter* × *liter per overpumping*. Biovac har ikke oppgitt anbefalt
  dose (servicemannen er spurt).
- Pumpa er oppgitt til **114–500 ml/min**. Siden regner med 114 ml/min til den er målt.
- Kjøringer skjer ca. én gang i døgnet eller sjeldnere, men 17.12 kl 18:41–18:44 startet den hvert
  minutt. Biovac ser altså ut til å kunne slå utgangen av og på flere ganger, og derfor finnes
  **sperren** (se under).
- Luftingen i anlegget påvirkes ikke av noe i dette prosjektet.

## Maskinvare og oppkobling

```
Biovac FK18-utgang
   │   ← strømtang, Shelly EM Gen3 kanal 0 (reverse=true)
   └── skjøteledning
         ├── fast last: lyspære 8 W + bordvifte ca. 50 W   (viser at Biovac er PÅ)
         └── Shelly Plus Plug S «pumpelogger» ── FK18-doseringspumpe (ca. 16 W)
```

| Enhet | Lokal IP | Innstillinger |
|---|---|---|
| Shelly EM Gen3 («Teknisk rom» i Shelly Cloud, vises som to kanaler) | `192.168.68.117` | Måling på `em1:0` med `reverse=true` (tanga sto snudd). Script 1 `fk18_logger`, starter ved oppstart. Ingen passord lokalt. |
| Shelly Plus Plug S «pumpelogger» | `192.168.68.133` | `auto_off=true`, `auto_off_delay` = kuttetid, `initial_state` settes av scriptet før hver kjøring. |

Viktig: pluggen har **bare strøm mens Biovac-utgangen er på**. Den starter derfor på nytt ved hver
kjøring, og alt som skal skje med den, avgjøres i sekundene etter at den dukker opp på nettet.

## Shelly-scriptet (`shelly/fk18_logger.js`)

### Måling (hvert 0,5 s)

- Effekt over `biovacOnW` (3 W) betyr Biovac PÅ.
- Pumpa regnes som gående fra start til effekten faller `pumpDropW` (8 W) under toppen. Toppen følges
  fra 2 s etter start.
- Hver kjøring lagres som `[unix, "HH:MM", em_sek, pumpe_sek, topp_W, rest_W, plugg_sek, antall_på, kilder]`.
  De siste 20 kjøringene (`slots`) ligger i KVS og overlever strømbrudd. Sum og dosetilstand ligger i
  `fk18_sum` og `fk18_dose`.

### Pluggen (hvert 3 s)

- Scriptet spør pluggen (`Sys.GetStatus`). Svarer den, er Biovac PÅ (start = nå minus pluggens oppetid).
  Slutter den å svare, er Biovac AV. Det gir Biovac-tid (`plugg_sek`) og hviletid uavhengig av tanga.
- Når pluggen dukker opp, kjører `syncPlug()`:
  1. leser pluggens konfig og om releet står på,
  2. henter ønsket innstilling fra `api.php?a=innstilling`,
  3. bestemmer om **denne** kjøringen skal dosere, i denne rekkefølgen:
     - **feriemodus** (`pause`): ikke dosér (med `siste_forst` doseres én siste gang først),
     - **hopp over neste** (`hopp_id` nyere enn sist brukt): ikke dosér,
     - **sperre**: dosert for under `sperre_min` minutter siden, så ikke dosér,
     - ellers dosér hver `hver_n`-te kjøring,
  4. slår releet av eller på straks hvis det står feil,
  5. forhåndsinnstiller pluggen for **neste** kjøring (`initial_state` on/off) og setter kuttetiden
     (`auto_off_delay`). Med sperre på står pluggen forhåndsinnstilt AV, og scriptet slår den på når
     dosering er tillatt.
- Scriptet teller også hvor mange ganger pluggreleet ble slått på, og av hvem (init/timer/HTTP_in/cloud …).
- Finner ikke scriptet nettsiden, brukes forrige kjente innstilling.

### Kontakt med nettsiden

| Når | Hva |
|---|---|
| 10 s etter oppstart | `push("start")` og henter modus |
| Etter hver kjøring | sender **hele** lagrede loggen, så det som ikke kom fram, kommer med neste gang |
| Etter `syncPlug` | `plugg_lest` eller `plugg_satt` |
| Hvert 5. minutt | henter innstillingen; er modusen ny, sendes `modus` (siden viser «Modus på Shelly») |
| Hver time (`pulsMin`) | livstegn `puls` |

Konfig øverst i scriptet (`CFG`): `ch`, `biovacOnW`, `pumpDropW`, `mlPerMin`, `slots`, `url`, `key`,
`pulsMin`, `plugIp`, `plugPollSek`.

Logg direkte på EM-en: `http://192.168.68.117/script/1/fk18` (nullstill med `?reset=1`).

## Nettsiden (`web/fk18/`)

- **Live:** watt, Biovac på/av, pumpe på/av, «Shelly EM sist hørt» og «Modus på Shelly». Den siste er
  oransje mens Shelly ennå ikke har hentet en ny modus (maks 5 min).
- **Grafikk:** naturtro anlegg (hvit PE-dobbelttank med styreskap, FK18-kanne, doseringspumpe på
  lokket, tørrstofftønner på stativ), lyst tema.
- **Tidslinje og døgngraf** (1 t / 6 t / 24 t / 7 døgn), tabell over kjøringer med Biovac-tid,
  pumpetid, anslått ml og hviletid. CSV-nedlasting.
- **Styring** ligger bak en knapp og krever passord:

| Modus | Kuttetid | ml/døgn ved 114 ml/min |
|---|---|---|
| Feriemodus | én siste dosering, så stopp | – |
| Feriemodus nå | stopper straks | 0 |
| 1 person | 15 s | ca. 25–30 |
| 2 personer (normal) | 30 s | ca. 55 |
| Besøk, 3 pers. | 45 s | ca. 85 |
| Besøk, 4 pers. | 60 s | ca. 115 |
| Fullt hus, 5 pers. | 72 s | ca. 135–140 |

Personmodusene doserer én gang i døgnet (`hver_n=1`, `sperre_min=1380`, altså 23 t).

- **Avansert** (sammenleggbar): egen kuttetid, «dosér hver n-te kjøring», sperre i minutter,
  «Hopp over neste kjøring» og «Angre hopp». Lagres som modus «Manuell».
- Endringer brukes fra neste gang Biovac starter.

## API (`web/fk18/api.php`)

| Kall | Hvem | Hva |
|---|---|---|
| `GET ?a=innstilling` | Shelly | `{onsket: {kutt_sek, hver_n, hopp_id, sperre_min, pause, siste_forst, modus, endret}}` |
| `POST ?a=innstilling` | Siden | Endrer innstillingen. Krever `passord` (sjekkes mot `inc/admin.php`). Etter 5 feil passord stenges det i 15 min. |
| `POST` (JSON med `key`) | Shelly | Kjøringer og status. `key` sjekkes mot `inc/nokkel.php`. Lagres per `unix`, så ingen duplikater. |
| `GET` | Siden | `{naa, status, onsket, kjoringer}` |

Tabeller i SQLite: `kjoring`, `status`, `innstilling`, `feilforsok`. Nye kolonner legges til automatisk
(ALTER TABLE) når api.php oppdateres, så databasen trenger ingen egen migrering. Standard ved ny
database: kutt 16 s, hver kjøring, sperre 30 min.

## Dose – anslag

- Egen beregning, ikke fra Biovac: ca. **40–70 ml FK18 per døgn for 2 personer**. Modusen
  «2 personer» (30 s ≈ 55 ml ved 114 ml/min) ligger midt i dette.
- Alle ml-tall på siden forutsetter 114 ml/min. Går pumpa egentlig fortere (opptil 500 ml/min), er dosen
  opptil 4 ganger større. **Mål pumpemengden med målebeger** før kuttetidene justeres videre.

## Hemmeligheter (ikke i git)

| Fil | Innhold | Hvor den ekte ligger |
|---|---|---|
| `web/fk18/inc/nokkel.php` | Delt nøkkel som Shelly sender. Må være lik `CFG.key` i scriptet. | På serveren og i scriptet på EM-en. |
| `web/fk18/inc/admin.php` | `password_hash` av passordet for styring. | På serveren. Passordet i klartekst står i `_passord.txt` i `C:\Private Prosjekter\rolf-wik.no\oppdatering\2026-12-17-fk18-kutt\` på PC-en. |

I repoet står `SETT_INN_NOKKEL` i `CFG.key`, og `*.example.php` er maler. `.gitignore` holder de ekte
filene, `_passord.txt` og databasen utenfor. **Ikke commit scriptet med den ekte nøkkelen.**

Nytt passord:

```
php -r "echo password_hash('nytt-passord', PASSWORD_DEFAULT);"
```

Legg hashen i `inc/admin.php` på serveren.

## Oppdatere og deploye

### Nettsiden

1. Endre i `web/fk18/` og commit hit.
2. Kopier de endrede filene til en ny mappe
   `C:\Private Prosjekter\rolf-wik.no\oppdatering\ÅÅÅÅ-MM-DD-fk18-<navn>\fk18\` med `sha256.txt`.
3. Deploy til rolf-wik.no (one.com) med `deploy.ps1`, som for resten av nettstedet.
4. **Ikke** overskriv `fk18/inc/nokkel.php`, `fk18/inc/admin.php` eller `fk18/data/` på serveren.

### Shelly-scriptet

- Lokalt: sett inn den ekte nøkkelen i `CFG.key` (ikke commit den).
- Last opp via EM-ens webgrensesnitt `http://192.168.68.117/` → Scripts → `fk18_logger`, eller med RPC:
  `Script.Stop` → `Script.PutCode` (i biter på maks 1024 tegn, `append:true` etter første) → `Script.Start`.
- Små endringer: hent koden med `Script.GetCode?id=1`, gjør endringen og legg den tilbake med
  `PutCode`. Da slipper man å håndtere nøkkelen.
- Shelly-JS (mJS) mangler blant annet `Array.sort`.
- Oppdater `shelly/fk18_logger.js` i repoet (med `SETT_INN_NOKKEL`) hver gang scriptet endres.

## Feilsøking

| Symptom | Sjekk |
|---|---|
| «Shelly EM sist hørt» er gammel | Livstegn kommer hver time. Sjekk at EM-en er på nett og at script 1 kjører. Raskeste fiks: start EM-en på nytt (scriptene starter ved oppstart). |
| «Modus på Shelly» er oransje lenge | Shelly henter modus hvert 5. min. Sjekk at `api.php?a=innstilling` svarer. |
| Pumpa går hele Biovac-tiden | Pluggen fikk ikke ny konfig. Se etter «klarte ikke å stille inn pluggen» i scriptloggen, og sjekk `auto_off` på `http://192.168.68.133/`. |
| Negative watt | Tanga står snudd: `EM1.SetConfig` med `reverse`. |
| Biovac-tid = pumpetid | Den faste lasten synes ikke på tanga. Sjekk at pære og vifte er på den målte fasen. |
| Starter hvert minutt | Biovac slår utgangen av og på. Sperren hindrer flere doseringer. |

## Åpne punkter

- [ ] **Mål pumpemengden** med målebeger (ml på f.eks. 30 s) og sett `mlPerMin` i scriptet.
- [ ] Få anbefalt dose (ml FK18 per liter) og volum per overpumping fra **servicemannen**.
- [ ] **Vurder loggen etter ferien**: kjøringer per døgn, faktisk pumpetid, om sperren slo inn.
      Juster så modus og kuttetid.
- [ ] Finne ut hvorfor Biovac av og til starter hvert minutt.

## Historikk

| Dato | Endring |
|---|---|
| 17.12.2026 | `fk18_pumpe.js`: logging og kutt 16 s via EM-releet. |
| 17.12.2026 | `fk18_logger.js`: bare logging; Shelly Plug overtar kuttet (auto-off 16 s). Tanga snudd (`reverse=true`). |
| 17.12.2026 | Nettsiden rolf-wik.no/fk18/ live; Shelly sender hele loggen og livstegn. |
| 17.12.2026 | Fast last pære + vifte; scriptet spør pluggen hvert 3 s (pluggtid = Biovac-tid). Side v2. |
| 17.12.2026 | Scriptet styrer pluggen fra siden: kuttetid, hver n-te, hopp over, sperre 30 min. |
| 17.12.2026 | Moduser: feriemodus og 1–5 personer. |
| 17.12.2026 | Shelly melder modus hvert 5. min; manuelle felt bak «Avansert». Lagt på GitHub. |
| 19.12.2026 | Scriptet stoppet 17.12 kl. 23:36 midt i en Biovac-kjøring, trolig «for mange samtidige kall» (grensa er 5). Alle kall går nå gjennom en kø (maks 3), timere er feilsikret, og `fk18_vakt.js` starter loggeren igjen hvis den stopper. |

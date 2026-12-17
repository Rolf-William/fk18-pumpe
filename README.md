# FK18-pumpe – logging og styring av fellingskjemikalie på Biovac-anlegget

Biovac-renseanlegget doserer FK18 (fellingskjemikalie) med en doseringspumpe som går for lenge
hver gang. Dette prosjektet måler hver kjøring med en Shelly EM Gen3, kutter pumpa tidligere med en
Shelly Plus Plug S, og viser alt på <https://rolf-wik.no/fk18/> (noindex, ikke lenket fra forsiden).

![Forhåndsvisning av siden](bilder/fk18-side-forhandsvisning.png)

## Oppkobling

```
Biovac pumpeutgang ── skjøteledning ─┬─ fast last (pære 8 W + bordvifte ca. 50 W)
   ↑ EM-tang (kanal 0, reverse=true) └─ Shelly Plug «pumpelogger» ── FK18-pumpe (ca. 16 W)
```

| Enhet | IP | Merknad |
|---|---|---|
| Shelly EM Gen3 («Teknisk rom») | 192.168.68.117 | Pumpe på `em1:0`. Script id 1 = `fk18_logger`. Ingen passord lokalt. |
| Shelly Plus Plug S «pumpelogger» | 192.168.68.133 | `initial_state=on`, `auto_off=true`, `auto_off_delay` styres av scriptet. |

Logg på EM-en: `http://192.168.68.117/script/1/fk18` (nullstill med `?reset=1`).

## Innhold

| Sti | Hva |
|---|---|
| `shelly/fk18_logger.js` | Scriptet som kjører på EM-en. Logger Biovac-tid og pumpetid, spør pluggen hvert 3. s, henter innstillinger fra nettsiden og stiller pluggen (kuttetid, hver n-te, hopp over, sperre, feriemodus). Lagrer de siste 20 kjøringene i KVS og sender hele loggen til nettsiden ved hver kjøring + livstegn hver time. |
| `shelly/arkiv/fk18_pumpe.js` | Første versjon som kuttet via EM-releet. Brukes ikke lenger. |
| `web/fk18/` | Nettsiden: `index.html` (lyst tema, anleggsgrafikk, tidslinje, døgngraf, styring bak knapp) og `api.php` (SQLite i `fk18/data/`). |
| `web/fk18/inc/*.example.php` | Maler for hemmelighetene (se under). |

## Hemmeligheter (ikke i git)

- `web/fk18/inc/nokkel.php` – nøkkelen Shelly-scriptet sender. Må være lik `CFG.key` i `fk18_logger.js`.
  I repoet står `SETT_INN_NOKKEL`; den ekte nøkkelen ligger på serveren og på Shelly-en.
- `web/fk18/inc/admin.php` – passord-hash for å endre innstillinger på siden. Passordet står i
  `_passord.txt` på PC-en (`C:\Private Prosjekter\rolf-wik.no\oppdatering\2026-12-17-fk18-kutt\`).

Kopier `*.example.php` til filnavnet uten `.example` og fyll inn. `.gitignore` holder dem utenfor.

## Oppdatere

- **Nettsiden:** deploy `web/fk18/` til rolf-wik.no (one.com) med `deploy.ps1` som før. Ikke overskriv
  `inc/nokkel.php`, `inc/admin.php` eller `data/` på serveren.
- **Shelly-scriptet:** sett inn den ekte nøkkelen i `CFG.key` lokalt (ikke commit), og last opp via
  `http://192.168.68.117/` → Scripts, eller `Script.PutCode` i biter på 1024 tegn. Små endringer: hent
  koden med `Script.GetCode`, gjør endringen og legg den tilbake. Shelly-JS mangler `Array.sort`.

## Moduser på siden

Feriemodus (én siste dosering, så stopp), Feriemodus nå (stopp straks), og 1–5 personer = 15/30/45/60/72 s
én gang i døgnet (sperre 1380 min). Lufting påvirkes ikke.

## Kjent / åpent

- Pumpa leverer 114–500 ml/min. Biovac-kjøring uten kutt var ca. 134–142 s; kuttet til 16 s fra 17.12.2026.
- Biovac har ingen anbefalt dose. Dose per kjøring = ml FK per liter × liter per overpumping; spør servicemann.
- Mistanke om at Biovac slår utgangen av/på (start hvert minutt 17.12 kl 18:41–18:44).

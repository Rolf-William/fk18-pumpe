// =====================================================================
// FK18 – logger Biovac-kjøretid og faktisk pumpetid (Shelly EM Gen3)
// ---------------------------------------------------------------------
// Oppkobling:
//   Biovac pumpeutgang -> skjøteledning
//       lyspære (fast last, viser at Biovac er PÅ)
//       Shelly Plug (Power-on default ON, Auto-off 16 s) -> pumpe
//   Strømtangen på EM-en (kanal 0) sitter på fasen FØR skjøteledningen.
//
//   0 W              = Biovac AV
//   pære + plugg     = Biovac PÅ, pumpa stoppet (kuttet av pluggen)
//   + pumpe          = pumpa går (fra start til effekten faller)
//
// Scriptet styrer pluggen (kuttetid, hopp over, hver n-te) etter innstillingene på nettsiden.
// Biovac-tid: Shelly Plug-en får strøm bare når Biovac er PÅ. Scriptet spør
// pluggen hvert 3. s; svarer den, er Biovac PÅ (start = nå − pluggens oppetid),
// og når den slutter å svare, er Biovac AV. Det gir Biovac-tid og hviletid
// selv om lampa er for svak til å synes på tangen.
// Kuttetid: settes på nettsiden. Når pluggen får strøm, leser scriptet pluggens
// auto-off-tid, henter ønsket tid fra nettsiden og stiller inn pluggen hvis de er ulike.
// Logg:      http://<shelly-ip>/script/<script-id>/fk18
// Nullstill: http://<shelly-ip>/script/<script-id>/fk18?reset=1
// Nettside: hver kjøring (og en livstegn-melding hver time) sendes til
//           https://rolf-wik.no/fk18/ – hele lagrede loggen sendes hver gang,
//           så kjøringer som ikke kom fram, kommer med neste gang.
// =====================================================================

let CFG = {
  ch: 0,            // målekanal: 0 = CT A, 1 = CT B
  biovacOnW: 3,     // over dette = Biovac PÅ (pære + plugg trekker strøm)
  pumpDropW: 8,     // pumpa (ca. 16 W) regnes som stoppet når effekten faller så mye under toppen
                    // (fast last nå: pære 8 W + bordvifte ca. 50 W; pluggen kutter pumpa etter 16 s)
  mlPerMin: 114,    // målt pumpemengde, for å anslå ml
  slots: 20,        // antall kjøringer som lagres permanent
  url: "https://rolf-wik.no/fk18/api.php",   // "" = ikke send til nettsiden
  key: "SETT_INN_NOKKEL",                    // samme som fk18/inc/nokkel.php på serveren
  pulsMin: 60,      // minutter mellom livstegn til nettsiden
  plugIp: "192.168.68.133",  // Shelly Plug «pumpelogger» ("" = ikke spør pluggen)
  plugPollSek: 3    // sekunder mellom hver gang pluggen spørres
};

let biovacOn = false, pumpOn = false;
let tBio = 0, pumpSek = 0, peakW = 0, restW = 0;
let startClock = "", startUnix = 0;
let sum = { n: 0, b: 0, p: 0, i: 0, f: 0 };  // n=kjøringer, b=Biovac-sek, p=pumpe-sek
let log = [];   // [unix, "HH:MM", em_sek (effekt over terskel), pumpe_sek, topp_W, rest_W, plugg_sek,
                //  antall ganger releet ble slått på, kilder (init/timer/HTTP_in/cloud/WS_in ...)]
let slotOf = {}; // unix -> KVS-plass
let plug = { on: false, start: 0, last: 0, miss: 0, busy: false, up: 0, out: false, ons: 0, src: "" };
let kuttSek = null;   // pluggens auto-off-tid slik den sist ble lest (0 = ikke kutt)

function sys() { return Shelly.getComponentStatus("sys"); }
// oppetid i sekunder med tidels presisjon
function up() { return Shelly.getUptimeMs() / 1000; }
function r1(x) { return Math.round(x * 10) / 10; }
function clock() { let s = sys(); return s.time ? s.time : "?"; }
function unix() { let s = sys(); return s.unixtime ? s.unixtime : 0; }
function power() {
  let s = Shelly.getComponentStatus("em1", CFG.ch);
  if (!s || typeof s.act_power !== "number") return 0;
  return Math.abs(s.act_power);
}
// Shelly tillater bare 5 RPC-kall samtidig; ett kall for mye kaster en feil som stopper scriptet.
// Alle kall går derfor gjennom call(): maks 3 samtidig, resten venter i kø.
let inFlight = 0, ko = [];
function call(m, p, cb) {
  if (inFlight >= 3) { if (ko.length < 15) ko.push([m, p, cb]); else print("FK18: kø full, dropper " + m); return; }
  inFlight++;
  try {
    Shelly.call(m, p, function (r, e, msg) {
      inFlight--;
      try { if (cb) cb(r, e, msg); } catch (x) { print("FK18 feil i svar på " + m + ": " + x); }
      if (ko.length && inFlight < 3) { let q = ko.splice(0, 1)[0]; call(q[0], q[1], q[2]); }
    });
  } catch (x) { inFlight--; print("FK18 kall feilet " + m + ": " + x); if (cb) { try { cb(null, -1, "" + x); } catch (y) {} } }
}
function vakt(f) { return function () { try { f(); } catch (x) { print("FK18 feil: " + x); } }; }
function kvsSet(k, v) { call("KVS.Set", { key: k, value: JSON.stringify(v) }); }

function store(bioSek, pSek) {
  addEntry([startUnix, startClock, bioSek, pSek, Math.round(peakW), Math.round(restW)]);
}

function addEntry(e) {
  if (sum.f === 0) sum.f = e[0];
  sum.n++; sum.b += e[2]; sum.p += e[3];
  let slot = sum.i;
  slotOf[e[0]] = slot;
  sum.i = (sum.i + 1) % CFG.slots;
  log.push(e);
  if (log.length > CFG.slots) log.splice(0, log.length - CFG.slots);
  kvsSet("fk18_" + slot, e);
  kvsSet("fk18_sum", sum);
  print("FK18: " + JSON.stringify(e));
  push("kjoring");
}

// Biovac-periode målt via pluggen: lagres som plugg_sek (felt 6) på EM-kjøringen
// som startet samtidig, eller som ny linje (EM-tid 0) hvis EM ikke så noe.
// EM-målingen beholdes uendret, så de to kan sammenlignes.
function plugDone(s, e, ons, src) {
  let dur = r1(e - s + CFG.plugPollSek / 2);
  let hit = null;
  for (let j = 0; j < log.length; j++) {
    if (Math.abs(log[j][0] - s) <= 20) hit = log[j];
  }
  print("FK18 plugg: Biovac PÅ " + s + " i ca. " + dur + " s");
  if (ons > 1) print("FK18 plugg: releet ble slått på " + ons + " ganger (" + src + ")");
  if (hit !== null) {
    while (hit.length < 9) hit.push(0);
    hit[6] = dur; hit[7] = ons; hit[8] = src;
    if (slotOf[hit[0]] !== undefined) kvsSet("fk18_" + slotOf[hit[0]], hit);
    push("plugg");
  } else {
    addEntry([s, "?", 0, 0, 0, 0, dur, ons, src]);
  }
}

// Dosering styres fra nettsiden: kuttetid, «dosér hver n-te kjøring» og «hopp over neste».
// Pluggen har bare strøm mens Biovac går, så alt avgjøres når den dukker opp:
//  1. les pluggens innstillinger og om releet står på
//  2. hent ønsket innstilling fra nettsiden
//  3. bestem om DENNE kjøringen skal pumpe; slå releet av/på straks hvis det står feil
//     (da går pumpa bare de få sekundene pluggen bruker på å starte)
//  4. forhåndsinnstill pluggen for NESTE kjøring (initial_state on/off) og kuttetid
//  Sperre: har pumpa dosert for under sperre_min minutter siden, får den ikke gå igjen
//  (Biovac kan slå utgangen av og på flere ganger). Med sperre på står pluggen
//  forhåndsinnstilt AV, og Shelly slår den på når en dosering er tillatt.
let dose = { c: 0, h: 0, t: 0 };   // c = kjøringer siden siste dosering, h = siste brukte hopp-id, t = siste dosering (unix)
let hverN = 1, nestePumper = true, skipThis = false, skipPumpSek = 0, sperreMin = 30, sperret = false;
let modusS = "", modusEndret = 0;   // modusen Shelly sist hentet fra nettsiden
function settModus(o) {
  if (!o || !o.endret) return false;
  let m = o.modus ? o.modus : "standard";
  if (o.pause) m = m + ((o.siste_forst && !(dose.t > o.endret)) ? " · én dosering igjen" : " · doserer ikke");
  else m = m + " · " + o.kutt_sek + " s";
  let endret = m !== modusS || o.endret !== modusEndret;
  modusS = m; modusEndret = o.endret;
  return endret;
}
function sjekkModus() {   // hvert 5. min: hent innstilling, si fra til siden hvis den er ny
  if (!CFG.url) return;
  call("HTTP.GET", { url: CFG.url + "?a=innstilling", timeout: 10 }, function (r) {
    let o = null;
    if (r && r.code === 200) { try { o = JSON.parse(r.body).onsket; } catch (x) {} }
    if (settModus(o)) push("modus");
  });
}

function plugRpc(m, q, cb) {
  call("HTTP.GET", { url: "http://" + CFG.plugIp + "/rpc/" + m + "?id=0" + q, timeout: 3 },
    function (r, err) {
      let j = null;
      if (err === 0 && r && r.code === 200) { try { j = JSON.parse(r.body); } catch (x) {} }
      cb(j);
    });
}
function syncPlug() {
  plugRpc("Switch.GetConfig", "", function (c) {
    if (!c) return;
    plugRpc("Switch.GetStatus", "", function (st) {
      if (!st) return;
      kuttSek = c.auto_off ? c.auto_off_delay : 0;
      if (!CFG.url) return;
      call("HTTP.GET", { url: CFG.url + "?a=innstilling", timeout: 10 }, function (r2, err2) {
        let o = null;
        if (err2 === 0 && r2 && r2.code === 200) { try { o = JSON.parse(r2.body).onsket; } catch (x) {} }
        if (!o) o = { kutt_sek: kuttSek, hver_n: hverN, hopp_id: dose.h, sperre_min: sperreMin };
        hverN = o.hver_n > 0 ? o.hver_n : 1;
        sperreMin = o.sperre_min > 0 ? o.sperre_min : 0;
        let now = unix();
        // denne kjøringen
        let pump = true;
        sperret = false;
        // feriemodus: ingen dosering. Med siste_forst doseres én gang til etter at modusen ble satt.
        let ferie = o.pause && !(o.siste_forst && !(dose.t > o.endret));
        if (ferie) { pump = false; sperret = true; }
        else if (o.hopp_id > dose.h) { pump = false; dose.h = o.hopp_id; }
        else if (sperreMin > 0 && dose.t > 0 && now - dose.t < sperreMin * 60) { pump = false; sperret = true; }
        else pump = dose.c + 1 >= hverN;
        if (!sperret) { if (pump) { dose.c = 0; dose.t = now; } else dose.c++; }
        kvsSet("fk18_dose", dose);
        settModus(o);
        nestePumper = !o.pause && dose.c + 1 >= hverN;   // etter siste dosering i ferie: forhåndsinnstill AV
        skipThis = !pump;
        skipPumpSek = (!pump && st.output && biovacOn) ? r1(up() - tBio) : 0;
        if (st.output !== pump) plugRpc("Switch.Set", "&on=" + (pump ? "true" : "false"), function () {});
        // neste kjøring + kuttetid
        let k = typeof o.kutt_sek === "number" ? o.kutt_sek : kuttSek;
        let want = { initial_state: (nestePumper && sperreMin === 0) ? "on" : "off", auto_off: k > 0 };
        if (k > 0) want.auto_off_delay = k;
        if (c.initial_state === want.initial_state && kuttSek === k) { push("plugg_lest"); return; }
        // config={"initial_state":"on|off","auto_off":true|false[,"auto_off_delay":k]} URL-kodet
        let q = "%7B%22initial_state%22%3A%22" + want.initial_state + "%22%2C%22auto_off%22%3A" +
                (k > 0 ? "true%2C%22auto_off_delay%22%3A" + k : "false") + "%7D";
        plugRpc("Switch.SetConfig", "&config=" + q, function (j) {
          if (j) { kuttSek = k; print("FK18: plugg satt " + JSON.stringify(want)); }
          else print("FK18: klarte ikke å stille inn pluggen");
          push("plugg_satt");
        });
      });
    });
  });
}

function addSrc(src) {
  if (!src) src = "?";
  if (plug.src.indexOf(src) < 0) plug.src = plug.src ? plug.src + "," + src : src;
}

function pollPlug() {
  if (!CFG.plugIp || plug.busy || inFlight >= 2) return;
  plug.busy = true;
  call("HTTP.GET", { url: "http://" + CFG.plugIp + "/rpc/Shelly.GetStatus", timeout: 2 },
    function (r, err) {
      plug.busy = false;
      let now = unix();
      if (!now) return;
      let st = null;
      if (err === 0 && r && r.code === 200) { try { st = JSON.parse(r.body); } catch (x) {} }
      if (st && st.sys) {
        let up_s = st.sys.uptime;
        let sw = st["switch:0"] || {};
        if (plug.on && up_s < plug.up) {          // pluggen har startet på nytt = strømmen var borte
          plug.on = false; plugDone(plug.start, plug.last, plug.ons, plug.src);
        }
        if (!plug.on) {
          plug.on = true; plug.start = now - up_s; plug.ons = 0; plug.src = ""; plug.out = false;
          Timer.set(500, false, vakt(syncPlug));
        }
        if (sw.output && !plug.out) { plug.ons++; addSrc(sw.source); }
        plug.out = !!sw.output;
        plug.up = up_s; plug.last = now; plug.miss = 0;
      } else if (plug.on) {
        plug.miss++;
        if (plug.miss >= 2) { plug.on = false; plugDone(plug.start, plug.last, plug.ons, plug.src); }
      }
    });
}

function push(hendelse) {
  if (!CFG.url) return;
  let body = { key: CFG.key, hendelse: hendelse, watt: power(), biovac_paa: biovacOn || plug.on,
               pumpe_paa: pumpOn, ml_per_min: CFG.mlPerMin, kutt_sek: kuttSek,
               hver_n: hverN, hopp_brukt: dose.h, neste_pumper: nestePumper, sperre_min: sperreMin,
               siste_dose: dose.t, sperret: sperret, modus: modusS, modus_endret: modusEndret,
               startet: biovacOn ? startUnix : (plug.on ? plug.start : 0), plugg_sist: plug.last, siste: log };
  call("HTTP.POST", { url: CFG.url, body: JSON.stringify(body),
                             content_type: "application/json", timeout: 10 },
    function (r, err, msg) {
      if (err !== 0 || !r || r.code !== 200) print("FK18 push feilet: " + err + " " + msg + " " + (r ? r.code : ""));
    });
}

function tick() {
  let p = power();
  let t = up();
  let bio = p > CFG.biovacOnW;

  if (!biovacOn && bio) {
    biovacOn = true; pumpOn = true; tBio = t; pumpSek = 0; peakW = p; restW = 0;
    startClock = clock(); startUnix = unix();
    push("biovac_start");   // vis «går nå» på nettsiden med en gang
  }
  if (biovacOn) {
    if (pumpOn) {
      // de første 2 s følger toppen effekten (startstrøm i vifta), deretter høyeste verdi
      if (t - tBio < 2) peakW = p;
      else if (p > peakW) peakW = p;
      if (t - tBio >= 2 && p < peakW - CFG.pumpDropW) { pumpOn = false; pumpSek = r1(t - tBio); push("pumpe_stopp"); }
    } else {
      restW = p;   // effekt med bare pære + plugg
    }
    if (!bio) {
      if (pumpOn) { pumpOn = false; pumpSek = r1(t - tBio); }
      biovacOn = false;
      store(r1(t - tBio), skipThis ? skipPumpSek : pumpSek);   // hoppet over/sperret: bare til Shelly slo av
      skipThis = false;
    }
  }
}

function report() {
  // enkel innstikksortering (Shelly har ikke Array.sort)
  let sorted = [];
  for (let j = 0; j < log.length; j++) {
    let k = sorted.length;
    while (k > 0 && sorted[k - 1][0] > log[j][0]) k--;
    sorted.splice(k, 0, log[j]);
  }
  let lines = [];
  for (let j = 0; j < sorted.length; j++) {
    let e = sorted[j];
    lines.push({ unix: e[0], kl: e[1], em_sek: e[2], pumpe_sek: e[3], topp_W: e[4], pare_W: e[5],
                 plugg_sek: e.length > 6 ? e[6] : null, plugg_paa: e.length > 7 ? e[7] : null,
                 plugg_kilde: e.length > 8 ? e[8] : null,
                 ml_ca: Math.round(e[3] * CFG.mlPerMin / 60),
                 biovac_ville_gitt_ml_ca: Math.round(e[2] * CFG.mlPerMin / 60) });
  }
  return {
    watt_naa: power(), biovac_paa: biovacOn || plug.on, pumpe_paa: pumpOn, plugg_svarer: plug.on,
    totalt: { kjoringer: sum.n, biovac_sek: sum.b, pumpe_sek: sum.p,
              ml_ca: Math.round(sum.p * CFG.mlPerMin / 60), fra_unix: sum.f },
    siste: lines
  };
}

HTTPServer.registerEndpoint("fk18", function (req, res) {
  if (req.query && req.query.indexOf("reset=1") >= 0) {
    sum = { n: 0, b: 0, p: 0, i: 0, f: 0 };
    log = [];
    kvsSet("fk18_sum", sum);
    for (let j = 0; j < CFG.slots; j++) call("KVS.Delete", { key: "fk18_" + j });
  }
  res.code = 200;
  res.headers = [["Content-Type", "application/json"]];
  res.body = JSON.stringify(report());
  res.send();
});

Shelly.call("KVS.GetMany", { match: "fk18_*" }, function (r) {
  if (r && r.items) {
    let items = r.items;
    if (items.length === undefined) {
      let arr = [];
      for (let k in items) arr.push({ key: k, value: items[k].value });
      items = arr;
    }
    for (let j = 0; j < items.length; j++) {
      try {
        let v = JSON.parse(items[j].value);
        if (items[j].key === "fk18_sum") { if (v.b !== undefined) sum = v; }
        else if (items[j].key === "fk18_dose") { if (v.c !== undefined) { dose = v; if (!dose.t) dose.t = 0; } }
        else if (v.length >= 6) { log.push(v); slotOf[v[0]] = JSON.parse(items[j].key.slice(5)); }
      } catch (e) {}
    }
  }
  call("Switch.Set", { id: 0, on: true }); // EM-releet brukes ikke lenger, holdes PÅ
  Timer.set(500, true, vakt(tick));
  Timer.set(CFG.plugPollSek * 1000, true, vakt(pollPlug));
  Timer.set(10000, false, function () { push("start"); sjekkModus(); });   // når nettet er oppe
  let n5 = 0;   // én timer: modus hvert 5. min, livstegn hver pulsMin
  Timer.set(300000, true, vakt(function () { n5++; if (n5 * 5 >= CFG.pulsMin) { n5 = 0; push("puls"); } else sjekkModus(); }));
  print("FK18-logger startet. Lagrede kjoringer: " + sum.n);
});

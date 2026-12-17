// =====================================================================
// FK18 doseringspumpe – logg kjøretid og begrens den (Shelly EM Gen3)
// ---------------------------------------------------------------------
// Kutting krever at pumpens fase går gjennom Shelly-releet
// (klemme I inn fra Biovac, klemme O ut til pumpa). Releet tåler maks 2 A.
// Logging virker uansett hvordan releet er koblet.
//
// Logg:     http://<shelly-ip>/script/<script-id>/fk18
// Nullstill: http://<shelly-ip>/script/<script-id>/fk18?reset=1
// Loggen lagres i Shelly-ens minne (KVS) og overlever strømbrudd.
// =====================================================================

let CFG = {
  ch: 0,             // målekanal: 0 = CT A, 1 = CT B
  onW: 5,            // W: over dette regnes pumpa som PÅ
  offW: 2,           // W: under dette regnes pumpa som AV
  mlPerMin: 114,     // målt pumpemengde (ml/min) – brukes for å anslå ml i loggen
  cutEnabled: true,  // false = bare logg. true = kutt etter maxSek
  maxSek: 16,        // maks kjøretid per Biovac-syklus (sekunder, desimaler ok)
  pauseMin: 10,      // minutter releet holdes AV etter kutt før ny sjekk
  probeSek: 2,       // sekunder releet står PÅ for å sjekke om Biovac fortsatt kjører
  slots: 20          // antall kjøringer som lagres permanent (maks ca. 40)
};

let state = "idle";   // idle | running | cut | probing
let tStart = 0, tCut = 0, tProbe = 0, probes = 0;
let startClock = "", startUnix = 0;
let cutTimer = null;
let lastSlot = -1, lastEntry = null;

// sum = {n: antall kjøringer, s: sum sekunder, k: antall kutt, i: neste plass, f: første unix}
let sum = { n: 0, s: 0, k: 0, i: 0, f: 0 };
let log = [];         // [unix, "HH:MM", sek, kuttet(0/1), biovac_min_ca]

function sys() { return Shelly.getComponentStatus("sys"); }
function up() { return sys().uptime; }
function clock() { let s = sys(); return s.time ? s.time : "?"; }
function unix() { let s = sys(); return s.unixtime ? s.unixtime : 0; }

function power() {
  let s = Shelly.getComponentStatus("em1", CFG.ch);
  if (!s || typeof s.act_power !== "number") return 0;
  return Math.abs(s.act_power);
}

function relay(on) { Shelly.call("Switch.Set", { id: 0, on: on }); }

function kvsSet(k, v) { Shelly.call("KVS.Set", { key: k, value: JSON.stringify(v) }); }

function store(sek, cut) {
  let e = [startUnix, startClock, sek, cut ? 1 : 0];
  if (sum.f === 0) sum.f = startUnix;
  sum.n++; sum.s += sek; if (cut) sum.k++;
  let slot = sum.i;
  lastSlot = slot; lastEntry = e;
  sum.i = (sum.i + 1) % CFG.slots;
  log.push(e);
  if (log.length > CFG.slots) log.splice(0, log.length - CFG.slots);
  kvsSet("fk18_" + slot, e);
  kvsSet("fk18_sum", sum);
  print("FK18 kjoring: " + JSON.stringify(e));
}

function doCut() {
  cutTimer = null;
  if (state !== "running") return;
  relay(false);
  store(up() - tStart, true);
  state = "cut"; tCut = up(); probes = 0;
}

function tick() {
  let p = power();
  let t = up();

  if (state === "idle") {
    if (p > CFG.onW) {
      state = "running";
      tStart = t; startClock = clock(); startUnix = unix();
      if (CFG.cutEnabled) cutTimer = Timer.set(CFG.maxSek * 1000, false, doCut);
    }
  } else if (state === "running") {
    if (p < CFG.offW) {
      if (cutTimer !== null) { Timer.clear(cutTimer); cutTimer = null; }
      store(t - tStart, false);
      state = "idle";
    }
  } else if (state === "cut") {
    if (t - tCut >= CFG.pauseMin * 60) {
      relay(true);
      state = "probing"; tProbe = t; probes++;
    }
  } else if (state === "probing") {
    if (t - tProbe >= CFG.probeSek) {
      if (p > CFG.onW) {        // Biovac kjører fortsatt -> kutt igjen
        relay(false);
        state = "cut"; tCut = t;
      } else {
        // Biovac sluttet mellom forrige sjekk og denne
        let maxMin = Math.round((t - tStart) / 60);
        let minMin = Math.max(0, Math.round((t - tStart - CFG.pauseMin * 60 - CFG.probeSek) / 60));
        if (lastEntry !== null) {
          lastEntry.push(minMin + "-" + maxMin);
          kvsSet("fk18_" + lastSlot, lastEntry);
        }
        print("FK18: Biovac-syklus ferdig etter " + minMin + "-" + maxMin + " min, " + probes + " sjekker");
        state = "idle";
      }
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
    lines.push({ unix: e[0], kl: e[1], sek: e[2], ml_ca: Math.round(e[2] * CFG.mlPerMin / 60), kuttet: e[3] === 1, biovac_min: e.length > 4 ? e[4] : null });
  }
  let dager = (sum.f > 0 && unix() > sum.f) ? (unix() - sum.f) / 86400 : 0;
  return {
    status: state, watt_naa: power(), kutt_aktiv: CFG.cutEnabled, maxSek: CFG.maxSek,
    totalt: {
      kjoringer: sum.n, sekunder: sum.s, kutt: sum.k,
      ml_ca: Math.round(sum.s * CFG.mlPerMin / 60),
      fra_unix: sum.f, dager: Math.round(dager * 10) / 10
    },
    siste: lines
  };
}

HTTPServer.registerEndpoint("fk18", function (req, res) {
  if (req.query && req.query.indexOf("reset=1") >= 0) {
    sum = { n: 0, s: 0, k: 0, i: 0, f: 0 };
    log = [];
    kvsSet("fk18_sum", sum);
    for (let j = 0; j < CFG.slots; j++) Shelly.call("KVS.Delete", { key: "fk18_" + j });
  }
  res.code = 200;
  res.headers = [["Content-Type", "application/json"]];
  res.body = JSON.stringify(report());
  res.send();
});

// Hent lagret logg fra KVS, og start deretter overvåkingen
Shelly.call("KVS.GetMany", { match: "fk18_*" }, function (r) {
  if (r && r.items) {
    let items = r.items;
    // nyere firmware: liste med {key, value}; eldre: objekt {key: {value}}
    if (items.length === undefined) {
      let arr = [];
      for (let k in items) arr.push({ key: k, value: items[k].value });
      items = arr;
    }
    for (let j = 0; j < items.length; j++) {
      let it = items[j];
      try {
        let v = JSON.parse(it.value);
        if (it.key === "fk18_sum") sum = v; else log.push(v);
      } catch (e) {}
    }
  }
  relay(true); // releet skal alltid være PÅ ved oppstart
  Timer.set(500, true, tick);
  print("FK18-script startet. Lagrede kjoringer: " + sum.n + ". Kutt aktivt: " + CFG.cutEnabled);
});

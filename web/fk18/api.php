<?php
// FK18-pumpelogg – mottar kjøringer fra Shelly EM (POST) og leverer dem til siden (GET).
declare(strict_types=1);
header_remove('X-Powered-By');
header('Cache-Control: no-store, max-age=0');
header('X-Robots-Tag: noindex, nofollow');
header('Content-Type: application/json; charset=utf-8');

function svar(int $kode, array $data): void {
    http_response_code($kode);
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

$dir = __DIR__ . '/data';
if (!is_dir($dir)) { @mkdir($dir, 0750, true); }
if (!is_file($dir . '/.htaccess')) { @file_put_contents($dir . '/.htaccess', "Require all denied\n"); }

try {
    $db = new PDO('sqlite:' . $dir . '/fk18.sqlite');
    $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $db->exec('CREATE TABLE IF NOT EXISTS kjoring (
        unix INTEGER PRIMARY KEY, biovac_sek REAL, pumpe_sek REAL,
        topp_w INTEGER, pare_w INTEGER, mottatt INTEGER)');
    $kol = $db->query('PRAGMA table_info(kjoring)')->fetchAll(PDO::FETCH_COLUMN, 1);
    if (!in_array('plugg_sek', $kol, true)) { $db->exec('ALTER TABLE kjoring ADD COLUMN plugg_sek REAL'); }
    if (!in_array('plugg_paa', $kol, true)) { $db->exec('ALTER TABLE kjoring ADD COLUMN plugg_paa INTEGER'); }
    if (!in_array('plugg_kilde', $kol, true)) { $db->exec('ALTER TABLE kjoring ADD COLUMN plugg_kilde TEXT'); }
    $db->exec('CREATE TABLE IF NOT EXISTS status (
        id INTEGER PRIMARY KEY CHECK (id = 1), sist INTEGER, watt REAL,
        biovac_paa INTEGER, pumpe_paa INTEGER, ml_per_min REAL, hendelse TEXT)');
    $kol = $db->query('PRAGMA table_info(status)')->fetchAll(PDO::FETCH_COLUMN, 1);
    foreach (['kutt_sek' => 'REAL', 'hver_n' => 'INTEGER', 'hopp_brukt' => 'INTEGER', 'neste_pumper' => 'INTEGER',
              'sperre_min' => 'REAL', 'siste_dose' => 'INTEGER', 'startet' => 'INTEGER', 'plugg_sist' => 'INTEGER', 'modus' => 'TEXT', 'modus_endret' => 'INTEGER'] as $k => $t) {
        if (!in_array($k, $kol, true)) { $db->exec("ALTER TABLE status ADD COLUMN $k $t"); }
    }
    $db->exec('CREATE TABLE IF NOT EXISTS innstilling (
        id INTEGER PRIMARY KEY CHECK (id = 1), kutt_sek REAL, endret INTEGER,
        hver_n INTEGER DEFAULT 1, hopp_id INTEGER DEFAULT 0)');
    $kol = $db->query('PRAGMA table_info(innstilling)')->fetchAll(PDO::FETCH_COLUMN, 1);
    if (!in_array('sperre_min', $kol, true)) { $db->exec('ALTER TABLE innstilling ADD COLUMN sperre_min REAL DEFAULT 0'); }
    if (!in_array('pause', $kol, true)) { $db->exec('ALTER TABLE innstilling ADD COLUMN pause INTEGER DEFAULT 0'); }
    if (!in_array('modus', $kol, true)) { $db->exec('ALTER TABLE innstilling ADD COLUMN modus TEXT'); }
    if (!in_array('siste_forst', $kol, true)) { $db->exec('ALTER TABLE innstilling ADD COLUMN siste_forst INTEGER DEFAULT 0'); }
    $db->exec('CREATE TABLE IF NOT EXISTS feilforsok (tid INTEGER)');
    // standard: kutt 16 s, hver kjøring, sperre 30 min (Rolf 17.12.2026)
    $db->exec('INSERT OR IGNORE INTO innstilling (id, kutt_sek, endret, hver_n, hopp_id, sperre_min) VALUES (1, 16, ' . time() . ', 1, 0, 30)');
} catch (Throwable $e) {
    svar(500, ['feil' => 'database']);
}

$metode = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$a = $_GET['a'] ?? '';

function onsket(PDO $db): ?array {
    $r = $db->query('SELECT kutt_sek, endret, hver_n, hopp_id, sperre_min, pause, modus, siste_forst FROM innstilling WHERE id = 1')->fetch(PDO::FETCH_ASSOC);
    if (!$r) return null;
    $r['kutt_sek'] = $r['kutt_sek'] === null ? null : (float)$r['kutt_sek'];
    $r['hver_n'] = max(1, (int)$r['hver_n']); $r['hopp_id'] = (int)$r['hopp_id']; $r['endret'] = (int)$r['endret'];
    $r['sperre_min'] = (float)($r['sperre_min'] ?? 0);
    $r['pause'] = (bool)(int)($r['pause'] ?? 0);
    $r['siste_forst'] = (bool)(int)($r['siste_forst'] ?? 0);
    return $r;
}

// Rolf endrer kuttetid fra siden (passord)
if ($metode === 'POST' && $a === 'innstilling') {
    $na = time();
    $db->prepare('DELETE FROM feilforsok WHERE tid < ?')->execute([$na - 900]);
    if ((int)$db->query('SELECT COUNT(*) FROM feilforsok')->fetchColumn() >= 5) {
        svar(429, ['feil' => 'For mange feil passord. Vent 15 minutter.']);
    }
    $in = json_decode((string)file_get_contents('php://input', false, null, 0, 2000), true);
    $hash = require __DIR__ . '/inc/admin.php';
    if (!is_array($in) || !is_string($in['passord'] ?? null) || !password_verify($in['passord'], $hash)) {
        $db->prepare('INSERT INTO feilforsok (tid) VALUES (?)')->execute([$na]);
        sleep(1);
        svar(403, ['feil' => 'Feil passord.']);
    }
    $gml = onsket($db) ?? ['kutt_sek' => 16.0, 'hver_n' => 1, 'hopp_id' => 0, 'sperre_min' => 0, 'pause' => false, 'modus' => null];
    $pause = array_key_exists('pause', $in) ? !empty($in['pause']) : $gml['pause'];
    $sisteForst = $pause && !empty($in['siste_forst']);
    $modus = array_key_exists('modus', $in) && (is_string($in['modus']) || $in['modus'] === null) ? substr((string)$in['modus'], 0, 40) : $gml['modus'];
    $sp = $in['sperre_min'] ?? $gml['sperre_min'];
    if (!is_numeric($sp) || $sp < 0 || $sp > 1440) { svar(400, ['feil' => 'Sperretid må være 0–1440 minutter.']); }
    $k = $in['kutt_sek'] ?? $gml['kutt_sek'];
    if (!is_numeric($k) || $k < 0 || $k > 600) { svar(400, ['feil' => 'Kuttetid må være 0–600 sekunder (0 = ikke kutt).']); }
    $n = $in['hver_n'] ?? $gml['hver_n'];
    if (!is_numeric($n) || $n < 1 || $n > 20) { svar(400, ['feil' => '«Hver n-te» må være 1–20.']); }
    $hopp = !empty($in['hopp_neste']) ? $na : $gml['hopp_id'];
    if (!empty($in['angre_hopp'])) { $hopp = (int)($db->query('SELECT hopp_brukt FROM status WHERE id = 1')->fetchColumn() ?: 0); }
    $db->prepare('INSERT OR REPLACE INTO innstilling (id, kutt_sek, endret, hver_n, hopp_id, sperre_min, pause, modus, siste_forst) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)')
       ->execute([round((float)$k, 1), $na, (int)$n, $hopp, round((float)$sp, 1), $pause ? 1 : 0, $modus, $sisteForst ? 1 : 0]);
    svar(200, ['ok' => true, 'onsket' => onsket($db)]);
}

// Shelly spør etter ønsket innstilling
if ($metode === 'GET' && $a === 'innstilling') {
    svar(200, ['onsket' => onsket($db)]);
}

if ($metode === 'POST') {
    $raw = file_get_contents('php://input', false, null, 0, 20000);
    $in = json_decode((string)$raw, true);
    $nokkel = require __DIR__ . '/inc/nokkel.php';
    if (!is_array($in) || !is_string($in['key'] ?? null) || !hash_equals($nokkel, $in['key'])) {
        svar(403, ['feil' => 'nøkkel']);
    }
    $na = time();
    $lagret = 0;
    $st = $db->prepare('INSERT OR REPLACE INTO kjoring (unix, biovac_sek, pumpe_sek, topp_w, pare_w, plugg_sek, plugg_paa, plugg_kilde, mottatt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT mottatt FROM kjoring WHERE unix = ?), ?))');
    foreach (($in['siste'] ?? []) as $e) {
        if (!is_array($e) || count($e) < 4) continue;
        $u = (int)$e[0];
        // bare fornuftige tidspunkt (etter 2026-01-01, ikke i fremtiden)
        if ($u < 1767225600 || $u > $na + 3600) continue;
        $st->execute([$u, (float)$e[2], (float)$e[3], (int)($e[4] ?? 0), (int)($e[5] ?? 0),
            isset($e[6]) && is_numeric($e[6]) ? (float)$e[6] : null,
            isset($e[7]) && is_numeric($e[7]) ? (int)$e[7] : null,
            isset($e[8]) && is_string($e[8]) ? substr($e[8], 0, 60) : null, $u, $na]);
        $lagret++;
    }
    $g = $db->query('SELECT kutt_sek, hver_n, hopp_brukt, neste_pumper, sperre_min, siste_dose, plugg_sist, modus, modus_endret FROM status WHERE id = 1')->fetch(PDO::FETCH_ASSOC)
         ?: ['kutt_sek' => null, 'hver_n' => null, 'hopp_brukt' => null, 'neste_pumper' => null, 'sperre_min' => null, 'siste_dose' => null, 'plugg_sist' => null, 'modus' => null, 'modus_endret' => null];
    $tall = function ($v, $gml) { return is_numeric($v) ? $v + 0 : $gml; };
    $kutt = $tall($in['kutt_sek'] ?? null, $g['kutt_sek']);
    $db->prepare('INSERT OR REPLACE INTO status (id, sist, watt, biovac_paa, pumpe_paa, ml_per_min, hendelse, kutt_sek,
        hver_n, hopp_brukt, neste_pumper, sperre_min, siste_dose, startet, plugg_sist, modus, modus_endret) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')->execute([
        $na, (float)($in['watt'] ?? 0), !empty($in['biovac_paa']) ? 1 : 0, !empty($in['pumpe_paa']) ? 1 : 0,
        (float)($in['ml_per_min'] ?? 114), substr((string)($in['hendelse'] ?? ''), 0, 20), $kutt,
        $tall($in['hver_n'] ?? null, $g['hver_n']), $tall($in['hopp_brukt'] ?? null, $g['hopp_brukt']),
        isset($in['neste_pumper']) && is_bool($in['neste_pumper']) ? (int)$in['neste_pumper'] : $g['neste_pumper'],
        $tall($in['sperre_min'] ?? null, $g['sperre_min']), $tall($in['siste_dose'] ?? null, $g['siste_dose']),
        is_numeric($in['startet'] ?? null) ? (int)$in['startet'] : null,
        (!empty($in['plugg_sist']) && is_numeric($in['plugg_sist'])) ? (int)$in['plugg_sist'] : $g['plugg_sist'],
        (is_string($in['modus'] ?? null) && $in['modus'] !== '') ? substr($in['modus'], 0, 120) : $g['modus'],
        (!empty($in['modus_endret']) && is_numeric($in['modus_endret'])) ? (int)$in['modus_endret'] : $g['modus_endret']]);
    svar(200, ['ok' => true, 'lagret' => $lagret, 'onsket' => onsket($db)]);
}

if ($metode === 'GET' || $metode === 'HEAD') {
    $rader = $db->query('SELECT unix, biovac_sek, pumpe_sek, topp_w, pare_w, plugg_sek, plugg_paa, plugg_kilde FROM kjoring ORDER BY unix DESC LIMIT 5000')
        ->fetchAll(PDO::FETCH_NUM);
    $s = $db->query('SELECT sist, watt, biovac_paa, pumpe_paa, ml_per_min, hendelse, kutt_sek, hver_n, hopp_brukt, neste_pumper, sperre_min, siste_dose, startet, plugg_sist, modus, modus_endret FROM status WHERE id = 1')
        ->fetch(PDO::FETCH_ASSOC) ?: null;
    svar(200, ['naa' => time(), 'status' => $s, 'onsket' => onsket($db), 'kjoringer' => $rader]);
}

header('Allow: GET, HEAD, POST');
svar(405, ['feil' => 'metode']);

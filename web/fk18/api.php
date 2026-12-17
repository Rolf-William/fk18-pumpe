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
    $db->exec('CREATE TABLE IF NOT EXISTS status (
        id INTEGER PRIMARY KEY CHECK (id = 1), sist INTEGER, watt REAL,
        biovac_paa INTEGER, pumpe_paa INTEGER, ml_per_min REAL, hendelse TEXT)');
} catch (Throwable $e) {
    svar(500, ['feil' => 'database']);
}

$metode = $_SERVER['REQUEST_METHOD'] ?? 'GET';

if ($metode === 'POST') {
    $raw = file_get_contents('php://input', false, null, 0, 20000);
    $in = json_decode((string)$raw, true);
    $nokkel = require __DIR__ . '/inc/nokkel.php';
    if (!is_array($in) || !is_string($in['key'] ?? null) || !hash_equals($nokkel, $in['key'])) {
        svar(403, ['feil' => 'nøkkel']);
    }
    $na = time();
    $lagret = 0;
    $st = $db->prepare('INSERT OR REPLACE INTO kjoring (unix, biovac_sek, pumpe_sek, topp_w, pare_w, plugg_sek, mottatt)
        VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT mottatt FROM kjoring WHERE unix = ?), ?))');
    foreach (($in['siste'] ?? []) as $e) {
        if (!is_array($e) || count($e) < 4) continue;
        $u = (int)$e[0];
        // bare fornuftige tidspunkt (etter 2026-01-01, ikke i fremtiden)
        if ($u < 1767225600 || $u > $na + 3600) continue;
        $st->execute([$u, (float)$e[2], (float)$e[3], (int)($e[4] ?? 0), (int)($e[5] ?? 0),
            isset($e[6]) && is_numeric($e[6]) ? (float)$e[6] : null, $u, $na]);
        $lagret++;
    }
    $db->prepare('INSERT OR REPLACE INTO status (id, sist, watt, biovac_paa, pumpe_paa, ml_per_min, hendelse)
        VALUES (1, ?, ?, ?, ?, ?, ?)')->execute([
        $na, (float)($in['watt'] ?? 0), !empty($in['biovac_paa']) ? 1 : 0, !empty($in['pumpe_paa']) ? 1 : 0,
        (float)($in['ml_per_min'] ?? 114), substr((string)($in['hendelse'] ?? ''), 0, 20)]);
    svar(200, ['ok' => true, 'lagret' => $lagret]);
}

if ($metode === 'GET' || $metode === 'HEAD') {
    $rader = $db->query('SELECT unix, biovac_sek, pumpe_sek, topp_w, pare_w, plugg_sek FROM kjoring ORDER BY unix DESC LIMIT 5000')
        ->fetchAll(PDO::FETCH_NUM);
    $s = $db->query('SELECT sist, watt, biovac_paa, pumpe_paa, ml_per_min, hendelse FROM status WHERE id = 1')
        ->fetch(PDO::FETCH_ASSOC) ?: null;
    svar(200, ['naa' => time(), 'status' => $s, 'kjoringer' => $rader]);
}

header('Allow: GET, HEAD, POST');
svar(405, ['feil' => 'metode']);

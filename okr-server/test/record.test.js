/** Kiểm thử ghi âm cuộc gọi (src/record.js, src/gsm.js, v28): server thật + PostgreSQL thật, Mitek và web app Apps Script giả. Cách chạy như flow.test.js. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Client } = require('pg');
const makeRecord = require('../src/record');
const { toPlayable, hasAudio } = require('../src/gsm');

const SECRET = 's'.repeat(64), DAY = '2027/01/01/';
/** File GSM giả: các khối ngẫu nhiên cố định, không phải ghi âm thật. */
function fakeGsm(blocks) {
  const data = Buffer.alloc(blocks * 65); let x = 12345;
  for (let i = 0; i < data.length; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; data[i] = x >> 16; }
  const set = (at, v) => { data[at >> 3] = (data[at >> 3] & ~(1 << (at & 7))) | (v << (at & 7)); };
  for (let f = 0; f < blocks * 2; f++) for (let k = 0; k < 4; k++) { const o = f * 260 + 36 + k * 56; set(o + 6, 0); set(o + 5, 1); set(o + 3, 1); set(o + 16, 0); set(o + 15, 0); }   // độ trễ hợp lệ 40..63, âm lượng nhỏ để không chạm ngưỡng
  const h = Buffer.alloc(60);
  h.write('RIFF', 0); h.writeUInt32LE(52 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(20, 16); h.writeUInt16LE(0x31, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(1625, 28); h.writeUInt16LE(65, 32); h.writeUInt16LE(2, 36); h.writeUInt16LE(320, 38);
  h.write('fact', 40); h.writeUInt32LE(4, 44); h.writeUInt32LE(blocks * 320, 48); h.write('data', 52); h.writeUInt32LE(data.length, 56);
  return Buffer.concat([h, data]);
}
const GSM = fakeGsm(50), hits = {};
let mitek, app, list = [], asked = [], dir;
const sign = (kind, o) => { const b = Buffer.from(JSON.stringify(o)).toString('base64url'); return b + '.' + crypto.createHmac('sha256', SECRET).update(kind + '|' + b).digest('base64url'); };
const ga = (p, sec = 60) => sign('ga', { p, het: Math.floor(Date.now() / 1000) + sec });
const listen = h => new Promise(r => { const s = http.createServer(h).listen(0, '127.0.0.1', () => r(s)); });
const at = s => 'http://127.0.0.1:' + s.address().port + '/';
const make = extra => makeRecord({ url: at(app) + 'exec', secret: SECRET, dir, base: at(mitek), minFree: 0, log: () => {}, ...extra });
const quiet = async (rec, t, headers = {}) => {
  const s = await listen((q, r) => rec.serve(q, r, new URL(q.url, 'http://x').searchParams.get('ga')));
  try { const r = await fetch(at(s) + '?ga=' + encodeURIComponent(t), { headers }); return { status: r.status, h: r.headers, b: Buffer.from(await r.arrayBuffer()) }; } finally { s.close(); }
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghiam-'));
  mitek = await listen((q, r) => { const n = q.url.split('/').pop(); hits[n] = (hits[n] || 0) + 1; if (/mat/.test(n)) { r.writeHead(404); return r.end('Not Found'); } r.end(/trong/.test(n) ? GSM.subarray(0, 60) : GSM); });
  app = await listen((q, r) => { asked.push(new URL(q.url, 'http://x').searchParams.get('dsga')); r.end(JSON.stringify({ ok: true, ds: list })); });
});
after(() => { mitek.close(); app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('giải nén GSM đúng từng mẫu như ffmpeg', () => {
  const o = toPlayable(GSM);
  assert.equal(o.length, 44 + 50 * 640);
  assert.equal(crypto.createHash('sha1').update(o.subarray(44)).digest('hex'), 'c0de5df2c6417241a7c20dde0915e06c5a57a94b');
  assert.equal(hasAudio(GSM), true); assert.equal(hasAudio(GSM.subarray(0, 60)), false); assert.equal(hasAudio(Buffer.from('<html>')), false);
  const pcm = Buffer.from(o); assert.equal(toPlayable(pcm), pcm);
});
test('tải ghi âm còn thiếu về kho, không tải lại, bỏ đường dẫn lạ', async () => {
  const rec = make();
  list = [DAY + 'cuoc-so-1.WAV', DAY + 'cuoc-mat-2.WAV', DAY + 'cuoc-trong-3.WAV', '../../etc/passwd', DAY + '../../../x.WAV'];
  const s = await rec.run();
  assert.equal(s.added, 1); assert.equal(s.missing, 2); assert.equal(s.error, '');
  assert.deepEqual(fs.readFileSync(path.join(dir, DAY, 'cuoc-so-1.WAV')), GSM);
  assert.deepEqual(fs.readdirSync(path.join(dir, DAY)), ['cuoc-so-1.WAV']);
  for (let i = 0; i < 4; i++) await rec.run();
  assert.equal(hits['cuoc-so-1.WAV'], 1); assert.equal(hits['cuoc-mat-2.WAV'], 3);
  const [b, g] = asked[0].split('.'); assert.equal(g, crypto.createHmac('sha256', SECRET).update('dsga|' + b).digest('base64url'));
  const st = await rec.status(); assert.equal(st.files, 1); assert.equal(st.bytes, GSM.length); assert.equal(st.from, '2027/01/01');
});
test('phát: đủ file, tua được, file đã lưu vẫn nghe được khi Mitek xoá', async () => {
  const rec = make({ base: 'http://127.0.0.1:1/' }), t = ga(DAY + 'cuoc-so-1.WAV'), full = toPlayable(GSM);
  const a = await quiet(rec, t); assert.equal(a.status, 200); assert.equal(a.h.get('content-type'), 'audio/wav'); assert.deepEqual(a.b, full);
  const r = await quiet(rec, t, { Range: 'bytes=100-199' }); assert.equal(r.status, 206); assert.equal(r.h.get('content-range'), 'bytes 100-199/' + full.length); assert.deepEqual(r.b, full.subarray(100, 200));
  assert.equal((await quiet(rec, t, { Range: 'bytes=' + full.length + '-' })).status, 416);
  assert.equal((await quiet(rec, t, { Range: 'bytes=-10' })).b.length, 10);
});
test('link giả, hết hạn, sai loại hoặc đường dẫn lạ bị từ chối', async () => {
  const rec = make(), p = DAY + 'cuoc-so-1.WAV', ok = ga(p);
  for (const t of ['', 'abc', ok.slice(0, -3) + 'AAA', ga(p, -1), sign('dsga', { p, het: 9e9 }), ga('../../etc/passwd'), ga('2027/01/01/../../../../etc/x.wav')]) assert.equal((await quiet(rec, t)).status, 403, t);
  assert.equal((await quiet(rec, ga(DAY + 'cuoc-mat-9.WAV'))).status, 404);
});
test('ổ đĩa gần đầy thì ngừng lưu nhưng vẫn phát được', async () => {
  const rec = make({ minFree: 1e18 }), p = DAY + 'cuoc-moi-5.WAV';
  list = [p]; assert.match((await rec.run()).error, /gần đầy/);
  assert.equal((await quiet(rec, ga(p))).status, 200); assert.equal(fs.existsSync(path.join(dir, p)), false);
});
test('server thật: ?ga= phát không cần token, ?ghiam= chỉ Trưởng phòng và Giám đốc', async () => {
  const PG = { PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT || '5432', PGUSER: process.env.PGUSER || 'okr', PGPASSWORD: process.env.PGPASSWORD || '' }, DB = 'okr_rec_' + Date.now().toString(36);
  const client = d => new Client({ host: PG.PGHOST, port: Number(PG.PGPORT), user: PG.PGUSER, password: PG.PGPASSWORD, database: d });
  const S = path.join(__dirname, '..', 'dist', 'server.js'), port = 4600 + Math.floor(Math.random() * 300), base = 'http://127.0.0.1:' + port + '/';
  const env = { ...process.env, ...PG, PGDATABASE: DB, TOKEN_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: '*', PORT: String(port), CALL_APP_URL: at(app) + 'exec', CALL_SECRET: SECRET, GHI_AM_DIR: dir, GHI_AM_BASE: at(mitek) };
  const admin = client('postgres'); await admin.connect(); await admin.query('CREATE DATABASE ' + DB);
  execFileSync('node', [S, 'create-director', 'sep', 'secret1', 'Sếp Thử'], { env });
  const proc = spawn('node', [S], { env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(base + 'health')).ok) break; } catch (e) { /* chưa lên */ } await new Promise(r => setTimeout(r, 250)); }
    const r = await fetch(base + '?ga=' + ga(DAY + 'cuoc-so-1.WAV')); assert.equal(r.status, 200); assert.equal((await r.arrayBuffer()).byteLength, 44 + 50 * 640);
    assert.equal((await fetch(base + '?ga=abc')).status, 403);
    const { token } = await (await fetch(base, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: 'sep', password: 'secret1' } }) })).json();
    const get = async t => (await fetch(base + '?ghiam=1&token=' + encodeURIComponent(t))).json();
    assert.equal((await get(token)).ghiAm.files, 1); assert.equal((await get('')).ok, false);
    const c = client(DB); await c.connect(); await c.query("UPDATE users SET role='employee', manager_id='x'"); await c.query("INSERT INTO users(id,username,name,role) VALUES('d','d','d','director')"); await c.end();
    assert.equal((await get(token)).ok, false);
  } finally { await new Promise(r => { proc.once('exit', r); proc.kill(); }); await admin.query('DROP DATABASE ' + DB); await admin.end(); }
});

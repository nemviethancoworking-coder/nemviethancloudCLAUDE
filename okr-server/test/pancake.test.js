/** Kiểm thử nút Pancake (src/pancake.js, v29): server thật + PostgreSQL thật, API Pancake giả theo đặc tả developer.pancake.biz. Cách chạy như flow.test.js. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Client, Pool } = require('pg');
const { makePancake, collectTokens, normPhone, phonesOf, parseTokens, SCHEMA } = require('../src/pancake');

const SECRET = 's'.repeat(64), TA = 'a'.repeat(30), TB = 'b'.repeat(30), NOW = Math.floor(Date.now() / 1000);
const PG = { PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT || '5432', PGUSER: process.env.PGUSER || 'okr', PGPASSWORD: process.env.PGPASSWORD || '' }, DB = 'okr_pk_' + Date.now().toString(36);
const conf = d => ({ host: PG.PGHOST, port: Number(PG.PGPORT), user: PG.PGUSER, password: PG.PGPASSWORD, database: d });
const S = path.join(__dirname, '..', 'dist', 'server.js');
const iso = ago => new Date((NOW - ago) * 1000).toISOString().slice(0, 19);
const cust = (psid, name, phones, ago) => ({ psid, name, phone_numbers: phones, updated_at: iso(ago), t: NOW - ago });
const DATA = {
  111: { token: TA, list: [cust('9001', 'Ngọc Thương', ['0981483487'], 86400 * 40), cust('9002', 'Người Khác', ['+84981483487'], 50), ...Array.from({ length: 150 }, (_, i) => cust('7' + i, 'K' + i, ['09000' + String(10000 + i)], 1000 + i))] },
  222: { token: TB, list: [cust('8001', 'Bảo', [{ phone_number: '0911222333' }], 100), cust('8002', 'Không số', [], 100), { ...cust('8003', 'Thuong Bui', [], 86400 * 20), notes: [{ message: 'đã gửi KH' }, { message: 'sđt 0905 661 935 nhé' }] }] },
};
let api, base, calls = [], flaky = 0, admin, pool, created = [];
before(async () => {
  api = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams, out = (c, j) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (u.pathname === '/v1/pages') return q.get('access_token') === 'good' ? out(200, { success: true, categorized: { activated: [{ id: '111', name: 'A', settings: { page_access_token: TA } }, { id: '222', name: 'B', settings: {} }, { id: '333', name: 'C', settings: {} }] } }) : out(200, { success: false, error_code: 105 });
    const g = /^\/v1\/pages\/(\d+)\/generate_page_access_token$/.exec(u.pathname);
    if (g) { created.push(req.method + g[1]); return g[1] === '222' ? out(200, { success: true, page_access_token: TB }) : out(200, { success: false, message: 'not admin' }); }
    const m = /^\/public_api\/v1\/pages\/(\d+)\/page_customers$/.exec(u.pathname), d = m && DATA[m[1]];
    calls.push(m && m[1]);
    if (flaky > 0) { flaky--; return out(429, {}); }
    if (!d || d.token !== q.get('page_access_token')) return out(200, { success: false, error_code: 102 });
    const n = Number(q.get('page_number')), z = Number(q.get('page_size'));
    assert.equal(q.get('order_by'), 'updated_at'); assert.ok(z <= 100); assert.ok(q.get('until') - q.get('since') <= 30 * 86400 + 3600);
    out(200, { success: true, customers: d.list.filter(c => c.t >= Number(q.get('since')) && c.t <= Number(q.get('until'))).slice((n - 1) * z, n * z) });
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + api.address().port;
  admin = new Client(conf('postgres')); await admin.connect(); await admin.query('CREATE DATABASE ' + DB);
  pool = new Pool(conf(DB)); await pool.query(SCHEMA);
});
after(async () => { await pool.end(); await admin.query('DROP DATABASE ' + DB); await admin.end(); api.close(); });
const make = o => makePancake({ tokens: '111:' + TA + ',222:' + TB, secret: SECRET, pool, api: base, gap: 1, log() {}, ...o });
const sign = (b, kind = 'pk') => b + '.' + crypto.createHmac('sha256', SECRET).update(kind + '|' + b).digest('base64url');
const ticket = (left = 600) => sign(Buffer.from(JSON.stringify({ het: NOW + left })).toString('base64url'));

test('chuẩn hoá số điện thoại và đọc cấu hình', () => {
  for (const v of ['0981483487', '+84 981 483 487', '84981483487', '981483487', '0084981483487', '+84(0)981483487']) assert.equal(normPhone(v), '0981483487', v);
  for (const v of ['', null, 'abc', '123', '<script>']) assert.equal(normPhone(v), '');
  assert.deepEqual(phonesOf({ phone_numbers: ['0911222333'], notes: [{ message: '0905661935' }, { message: 'zalo +84 905.661.935, giá 6.790.000, mã 153399438117092' }, null] }), ['0911222333', '0905661935']); assert.deepEqual(phonesOf({ phone_numbers: null }), []);
  assert.deepEqual(parseTokens('111:' + TA + ',hỏng,222:ngắn'), [{ id: '111', token: TA }]);
});
test('lấy khách của mọi trang, qua nhiều trang kết quả; lần sau chỉ lấy phần mới', async () => {
  const p = make(); flaky = 1; await p.run();
  const s = await p.status(); assert.deepEqual(s.errors, {}); assert.equal(s.phones, 153); assert.equal((await p.find('0905661935', 'Thuong Bui')).psid, '8003'); assert.equal(s.pagesWithPhones, 2);
  const first = calls.length; await p.run(); assert.equal(calls.length - first, 3);   // giờ gần nhất: trang 111 có 151 khách (2 lượt), trang 222 một lượt
});
test('số trùng: ưu tiên đúng tên, không có thì lấy hội thoại mới nhất', async () => {
  const p = make();
  assert.equal((await p.find('0981483487', ' ngọc  thương ')).psid, '9001');
  assert.equal((await p.find('0981483487', 'Tên lạ')).psid, '9002');
  assert.equal(await p.find('0999999999', 'x'), null);
});
test('trang sai mã chỉ báo lỗi trang đó, lỗi không lộ mã', async () => {
  const p = make({ tokens: '111:' + 'z'.repeat(30) + ',222:' + TB }); await p.run();
  const s = await p.status(); assert.deepEqual(Object.keys(s.errors), ['111']); assert.doesNotMatch(JSON.stringify(s), /zzzz|bbbb/);
});
test('cài đặt: lấy mã có sẵn, chỉ tạo mã khi được phép và chỉ cho trang thiếu', async () => {
  const a = await collectTokens('good', { api: base }); assert.equal(a.line, '111:' + TA); assert.equal(a.missing.length, 2); assert.deepEqual(created, []);
  const b = await collectTokens('good', { api: base, create: true }); assert.equal(b.line, '111:' + TA + ',222:' + TB); assert.deepEqual(created, ['POST222', 'POST333']);
  await assert.rejects(collectTokens('bad', { api: base }), /105/);
});
test('server thật: nút chuyển đúng hội thoại, vé sai bị từ chối, tình trạng chỉ cấp trên xem', async () => {
  const port = 4900 + Math.floor(Math.random() * 90), url = 'http://127.0.0.1:' + port + '/';
  const env = { ...process.env, ...PG, PGDATABASE: DB, TOKEN_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: '*', PORT: String(port), CALL_APP_URL: '', CALL_SECRET: SECRET, PANCAKE_TOKENS: '111:' + TA + ',222:' + TB, PANCAKE_API: base };
  execFileSync('node', [S, 'create-director', 'sep', 'secret1', 'Sếp Thử'], { env });
  const out = (await new Promise((ok, no) => { const c = spawn('node', [S, 'pancake-tokens'], { env, stdio: ['pipe', 'pipe', 'ignore'] }); let o = ''; c.stdout.on('data', d => { o += d; }); c.on('close', n => n ? no(new Error('mã thoát ' + n)) : ok(o)); c.stdin.end('good\n'); })).split('\n');
  assert.deepEqual(out.slice(0, 2), ['2', '111:' + TA]);
  const proc = spawn('node', [S], { env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(url + 'health')).ok) break; } catch (e) { /* chưa lên */ } await new Promise(r => setTimeout(r, 250)); }
    const press = f => fetch(url + 'pancake', { method: 'POST', body: new URLSearchParams(f), redirect: 'manual' });
    const a = await press({ pk: ticket(), s: '0981483487', t: 'Ngọc Thương' }); assert.equal(a.status, 303); assert.equal(a.headers.get('location'), 'https://pancake.vn/111?c_id=111_9001');
    const n = await press({ pk: ticket(), s: '0977000111', t: '<b>x' }), html = await n.text(); assert.equal(n.status, 404); assert.match(html, /0977000111/); assert.doesNotMatch(html, /<b>x/);
    for (const t of ['', 'abc', ticket(-1), ticket().slice(0, -3) + 'AAA', sign(Buffer.from(JSON.stringify({ het: NOW + 600 })).toString('base64url'), 'ga')]) assert.equal((await press({ pk: t, s: '0981483487' })).status, 403);
    const { token } = await (await fetch(url, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: 'sep', password: 'secret1' } }) })).json();
    assert.equal((await (await fetch(url + '?pancake=1&token=' + encodeURIComponent(token))).json()).pancake.pages, 2);
    assert.equal((await (await fetch(url + '?pancake=1')).json()).ok, false);
  } finally { await new Promise(r => { proc.once('exit', r); proc.kill(); }); }
});

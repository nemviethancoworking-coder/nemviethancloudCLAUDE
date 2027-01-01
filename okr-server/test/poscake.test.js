/** Kiểm thử trạng thái đơn POSCake (src/poscake.js, v31): server thật + PostgreSQL thật, API POSCake giả. Cách chạy như flow.test.js. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { Client, Pool } = require('pg');
const makePoscake = require('../src/poscake');

const SECRET = 's'.repeat(64), KEY = 'k'.repeat(32), NOW = Math.floor(Date.now() / 1000), DAY = 86400;
const PG = { PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT || '5432', PGUSER: process.env.PGUSER || 'okr', PGPASSWORD: process.env.PGPASSWORD || '' }, DB = 'okr_pos_' + Date.now().toString(36);
const conf = d => ({ host: PG.PGHOST, port: Number(PG.PGPORT), user: PG.PGUSER, password: PG.PGPASSWORD, database: d });
const S = path.join(__dirname, '..', 'dist', 'server.js');
const order = (id, phone, status, ago, ship) => ({ id, bill_phone_number: phone, status, t: NOW - ago, shipping_address: ship ? { phone_number: ship } : null });
let orders = [
  order(1, '0911000001', 0, 100), order(2, '0911000002', 1, 100), order(3, '0911000003', 0, 50), order(4, '0911000003', 3, DAY * 400),
  order(5, '0911000004', 6, 100), order(6, '0911000005', 7, 100), order(7, '0911000006', 17, 100), order(8, null, 0, 100), order(9, '0911000007', 0, 100, '+84911000008'),
  ...Array.from({ length: 250 }, (_, i) => order(1000 + i, '09120' + String(10000 + i), 0, 200 + i)),
];
let api, base, reqs = 0, down = false, noFields = false, admin, pool;
before(async () => {
  api = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'), q = u.searchParams, out = (c, j) => { res.writeHead(c); res.end(JSON.stringify(j)); };
    reqs++; assert.equal(req.method, 'GET');
    if (u.pathname !== '/shops/77/orders' || q.get('api_key') !== KEY) return out(403, { success: false, error_code: 105 });
    if (down && Number(q.get('startDateTime')) < NOW - 100 * DAY) return out(400, { success: false, error_code: 1 });
    assert.equal(q.get('updateStatus'), 'updated_at');
    const z = Number(q.get('page_size')), n = Number(q.get('page_number')), all = orders.filter(o => o.t >= Number(q.get('startDateTime')) && o.t <= Number(q.get('endDateTime')));
    let data = all.slice((n - 1) * z, n * z);
    if (noFields && q.has('fields[]')) data = data.map(() => ({}));
    out(200, { success: true, data, page_number: n, page_size: z, total_entries: all.length, total_pages: Math.ceil(all.length / z) });
  });
  await new Promise(r => api.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + api.address().port;
  admin = new Client(conf('postgres')); await admin.connect(); await admin.query('CREATE DATABASE ' + DB);
  pool = new Pool(conf(DB)); await pool.query(makePoscake.SCHEMA);
});
after(async () => { await pool.end(); await admin.query('DROP DATABASE ' + DB); await admin.end(); api.close(); });
const make = o => makePoscake({ key: KEY, shop: '77', pool, api: base, gap: 0, start: NOW - 500 * DAY, log() {}, ...o });

test('lỗi giữa chừng: chưa đủ đơn cũ thì báo du=false; lần sau làm tiếp tới đủ', async () => {
  const p = make(); down = true; await p.run();
  let r = await p.lookup(['0911000001', '0911000003']); assert.equal(r.du, false); assert.deepEqual(r.moi.sort(), ['0911000001', '0911000003']); assert.match((await p.status()).error, /lỗi 1/);
  down = false; await p.run();
  r = await p.lookup(['0911000003']); assert.equal(r.du, true); assert.deepEqual(r.xn, ['0911000003']); assert.equal((await p.status()).error, ''); assert.equal((await p.status()).orders, 259);
});
test('đúng quy tắc: huỷ là Đã xác nhận, đã xoá không tính, chờ xác nhận là Mới, không có đơn thì vắng mặt', async () => {
  const r = await make().lookup(['0911000001', '+84 911 000 002', '0911000004', '0911000005', '0911000006', '0911000008', '0999999999', 'x', '0912010249']);
  assert.deepEqual(r.xn.sort(), ['+84 911 000 002', '0911000004']); assert.deepEqual(r.moi.sort(), ['0911000001', '0911000006', '0911000008', '0912010249']);
});
test('đơn đổi trạng thái được cập nhật; lượt thường chỉ gọi ít lần; không hỗ trợ fields thì vẫn lấy được', async () => {
  const p = make(); await p.run(); orders[0].status = 1; orders[0].t = NOW; const a = reqs; noFields = true; await p.run(); noFields = false;
  assert.ok(reqs - a <= 6, String(reqs - a)); assert.deepEqual((await p.lookup(['0911000001'])).xn, ['0911000001']);
});
test('mã sai báo lỗi, không lộ mã', async () => {
  const p = make({ key: 'z'.repeat(32) }); await p.run(); const s = JSON.stringify(await p.status()); assert.match(s, /105/); assert.doesNotMatch(s, /zzzz/);
  await assert.rejects(p.check(), /105/); assert.ok(await make().check() > 200);
});
test('server thật: POST /don cần vé đúng, gọi được từ nguồn khác; chưa cấu hình thì không có NOPE', async () => {
  const sign = (b, k) => b + '.' + crypto.createHmac('sha256', SECRET).update(k + '|' + b).digest('base64url'), ve = (left = 600, k = 'pk') => sign(Buffer.from(JSON.stringify({ het: NOW + left })).toString('base64url'), k);
  const go = async (key, f) => {
    const port = 5000 + Math.floor(Math.random() * 900), url = 'http://127.0.0.1:' + port + '/';
    const proc = spawn('node', [S], { env: { ...process.env, ...PG, PGDATABASE: DB, TOKEN_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: 'https://a.b', PORT: String(port), CALL_SECRET: SECRET, POSCAKE_KEY: key, POSCAKE_SHOP: '77', POSCAKE_API: base }, stdio: 'ignore' });
    try {
      for (let i = 0; i < 60; i++) { try { if ((await fetch(url + 'health')).ok) break; } catch (e) { /* chưa lên */ } await new Promise(r => setTimeout(r, 250)); }
      await f((pk, ds) => fetch(url + 'don', { method: 'POST', headers: { Origin: 'https://x.googleusercontent.com' }, body: JSON.stringify({ pk, ds }) }));
    } finally { await new Promise(r => { proc.once('exit', r); proc.kill(); }); }
  };
  await go(KEY, async ask => {
    const r = await ask(ve(), ['0911000002', '0999999999']); assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const j = await r.json(); assert.deepEqual(j.xn, ['0911000002']); assert.deepEqual(j.moi, []);
    for (const t of ['', null, ve(-1), ve(600, 'ga')]) assert.equal((await ask(t, ['0911000002'])).status, 403);
  });
  await go('', async ask => { const j = await (await ask(ve(), ['0911000002'])).json(); assert.equal(j.on, false); assert.equal(j.du, false); });
});

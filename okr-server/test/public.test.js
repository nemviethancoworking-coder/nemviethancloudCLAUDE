/** Kiểm thử v26: người chưa đăng nhập không lấy được bất kỳ dữ liệu nào. Server thật + PostgreSQL thật, cách chạy như flow.test.js. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const { Client } = require('pg');

const PGENV = { PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT || '5432', PGUSER: process.env.PGUSER || 'okr', PGPASSWORD: process.env.PGPASSWORD || '' };
const DBNAME = 'okr_public_' + Date.now().toString(36), PORT = 4600 + Math.floor(Math.random() * 300), BASE = 'http://127.0.0.1:' + PORT + '/';
const SERVER = path.join(__dirname, '..', 'dist', 'server.js');
const env = { ...process.env, ...PGENV, PGDATABASE: DBNAME, PORT: String(PORT), TOKEN_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: '*' };
const client = database => new Client({ host: PGENV.PGHOST, port: Number(PGENV.PGPORT), user: PGENV.PGUSER, password: PGENV.PGPASSWORD, database });
let admin, db, server, token;
const get = async q => (await fetch(BASE + q)).text();
const login = async () => (await fetch(BASE, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: 'sep.bimat', password: 'secret1' } }) })).json();

before(async () => {
  admin = client('postgres'); await admin.connect(); await admin.query('CREATE DATABASE ' + DBNAME);
  execFileSync('node', [SERVER, 'create-director', 'sep.bimat', 'secret1', 'Tên Bí Mật'], { env });
  server = spawn('node', [SERVER], { env, stdio: 'ignore' });
  for (let i = 0; ; i++) { try { if ((await fetch(BASE + 'health')).ok) break; } catch (e) { /* chưa lên */ } if (i > 60) throw new Error('Server không khởi động được'); await new Promise(r => setTimeout(r, 250)); }
  db = client(DBNAME); await db.connect();
  token = (await login()).token;
});
after(async () => {
  await db.end();
  await new Promise(r => { server.once('exit', r); server.kill(); });
  await admin.query('DROP DATABASE ' + DBNAME); await admin.end();
});

const DUONG = ['', '?t=1', '?v=abc', '?token=', '?work=1', '?workTask=x', '?notif=1', '?flow=list', '?call=1', 'file/abc', '?token=bia.99999999999999.abc', '?token=bia'];
test('GET không có phiên hợp lệ: bị từ chối, không lộ tên, tài khoản hay dữ liệu', async () => {
  for (const q of DUONG) {
    const txt = await get(q), j = JSON.parse(txt);
    assert.equal(j.ok, false, q); assert.equal(j.auth, true, q);
    assert.deepEqual(Object.keys(j).sort(), ['auth', 'error', 'ok'], q);
    assert.ok(!/Bí Mật|bimat/.test(txt), q);
  }
});
test('dấu phiên bản dữ liệu đúng nhưng không đăng nhập cũng bị từ chối', async () => {
  const v = JSON.parse(await get('?token=' + encodeURIComponent(token))).version;
  const j = JSON.parse(await get('?v=' + encodeURIComponent(v)));
  assert.equal(j.ok, false); assert.equal(j.auth, true);
});
test('health và ping vẫn mở, không kèm dữ liệu', async () => {
  for (const q of ['health', '?ping=1']) { const txt = await get(q); assert.equal(JSON.parse(txt).ok, true); assert.ok(!/Bí Mật|bimat/.test(txt)); }
});
test('đăng nhập sai không kèm dữ liệu; đăng nhập đúng vẫn nhận đủ', async () => {
  const sai = await (await fetch(BASE, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: 'sep.bimat', password: 'sai' } }) })).json();
  assert.equal(sai.ok, false); assert.equal(sai.db, undefined);
  const dung = await login(); assert.equal(dung.ok, true); assert.equal(dung.db.users[0].username, 'sep.bimat');
  const j = JSON.parse(await get('?token=' + encodeURIComponent(token))); assert.equal(j.ok, true); assert.equal(j.db.users.length, 1);
});
test('tài khoản bị khoá thì mã phiên cũ không lấy được dữ liệu', async () => {
  await db.query('UPDATE users SET active=false');
  try { const txt = await get('?token=' + encodeURIComponent(token)); assert.equal(JSON.parse(txt).ok, false); assert.ok(!/Bí Mật|bimat/.test(txt)); }
  finally { await db.query('UPDATE users SET active=true'); }
});

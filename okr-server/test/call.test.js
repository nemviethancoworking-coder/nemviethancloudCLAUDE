/** Kiểm thử module Check gọi khách (src/call.js, v25) với server thật + PostgreSQL thật. Cách chạy như flow.test.js. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const { Client } = require('pg');

const PGENV = { PGHOST: process.env.PGHOST || '127.0.0.1', PGPORT: process.env.PGPORT || '5432', PGUSER: process.env.PGUSER || 'okr', PGPASSWORD: process.env.PGPASSWORD || '' };
const DBNAME = 'okr_call_' + Date.now().toString(36), SECRET = 's'.repeat(64), APP = 'https://script.example/exec';
const SERVER = path.join(__dirname, '..', 'dist', 'server.js');
const procs = [];
let admin, on, off, port = 4200 + Math.floor(Math.random() * 300);
const env = extra => ({ ...process.env, ...PGENV, PGDATABASE: DBNAME, TOKEN_SECRET: 'x'.repeat(40), ALLOWED_ORIGINS: '*', ...extra });
const client = database => new Client({ host: PGENV.PGHOST, port: Number(PGENV.PGPORT), user: PGENV.PGUSER, password: PGENV.PGPASSWORD, database });
async function start(extra) {
  const p = ++port, base = 'http://127.0.0.1:' + p + '/';
  procs.push(spawn('node', [SERVER], { env: env({ PORT: String(p), ...extra }), stdio: 'ignore' }));
  for (let i = 0; i < 60; i++) { try { if ((await fetch(base + 'health')).ok) return base; } catch (e) { /* chưa lên */ } await new Promise(r => setTimeout(r, 250)); }
  throw new Error('Server không khởi động được');
}
const login = async base => (await fetch(base, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: 'sep', password: 'secret1' } }) })).json();
const call = async (base, token) => (await fetch(base + '?call=1' + (token ? '&token=' + encodeURIComponent(token) : ''))).json();

before(async () => {
  admin = client('postgres'); await admin.connect(); await admin.query('CREATE DATABASE ' + DBNAME);
  execFileSync('node', [SERVER, 'create-director', 'sep', 'secret1', 'Sếp Thử'], { env: env() });
  on = await start({ CALL_APP_URL: APP, CALL_SECRET: SECRET });
  off = await start({ CALL_APP_URL: '', CALL_SECRET: '' });
});
after(async () => {
  await Promise.all(procs.map(p => new Promise(r => { p.once('exit', r); p.kill(); })));
  await admin.query('DROP DATABASE ' + DBNAME); await admin.end();
});

test('cấp vé đúng người đăng nhập, ký đúng, sống 2 phút, mỗi lần một mã', async () => {
  const { token } = await login(on), a = await call(on, token), b = await call(on, token);
  assert.equal(a.ok, true); assert.ok(a.url.startsWith(APP + '?ve=')); assert.notEqual(a.url, b.url);
  const [body, sig] = new URL(a.url).searchParams.get('ve').split('.');
  assert.equal(sig, crypto.createHmac('sha256', SECRET).update(body).digest('base64url'));
  const v = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(v.u, 'sep'); assert.equal(v.n, 'Sếp Thử');
  const con = v.het - Date.now() / 1000; assert.ok(con > 100 && con <= 121);
  assert.ok(!JSON.stringify(a).includes(SECRET) && !a.url.includes(token));
});
test('chưa đăng nhập hoặc token giả thì không có vé', async () => {
  for (const t of ['', 'bia.99999999999999.abc']) { const j = await call(on, t); assert.equal(j.ok, false); assert.equal(j.auth, true); assert.equal(j.url, undefined); }
});
test('tài khoản bị khoá thì không có vé', async () => {
  const { token } = await login(on), c = client(DBNAME);
  await c.connect();
  try { await c.query('UPDATE users SET active=false'); const j = await call(on, token); assert.equal(j.ok, false); assert.match(j.error, /khoá/); }
  finally { await c.query('UPDATE users SET active=true'); await c.end(); }
});
test('máy chủ chưa cài module: báo rõ, phần còn lại vẫn chạy', async () => {
  const s = await login(off); assert.equal(s.ok, true);
  const j = await call(off, s.token); assert.equal(j.ok, false); assert.match(j.error, /chưa được cài/); assert.ok(!j.auth);
});
test('v27: vé của Quản lý kèm đúng nhân sự dưới quyền; nhân viên và Giám đốc thì không có', async () => {
  const c = client(DBNAME);
  await c.connect();
  const ph = (await c.query("SELECT pass_hash FROM users WHERE username='sep'")).rows[0].pass_hash;
  const them = (id, role, boss) => c.query('INSERT INTO users(id,username,pass_hash,name,role,manager_id) VALUES($1,$1,$2,$1,$3,$4)', [id, ph, role, boss]);
  const ve = async u => {
    const s = await (await fetch(on, { method: 'POST', body: JSON.stringify({ action: 'login', payload: { username: u, password: 'secret1' } }) })).json();
    const j = await call(on, s.token);
    return JSON.parse(Buffer.from(new URL(j.url).searchParams.get('ve').split('.')[0], 'base64url'));
  };
  try {
    const sep = (await c.query("SELECT id FROM users WHERE username='sep'")).rows[0].id;
    await them('tp', 'head', sep); await them('ql1', 'manager', 'tp'); await them('ql2', 'manager', 'tp'); await them('ql3', 'manager', 'tp');
    await them('nv1', 'employee', 'ql1'); await them('nv2', 'employee', 'ql1'); await them('nv3', 'employee', 'ql2');
    assert.deepEqual((await ve('ql1')).ql.sort(), ['nv1', 'nv2']);
    assert.deepEqual((await ve('ql2')).ql, ['nv3']);
    for (const u of ['ql3', 'nv1', 'tp', 'sep']) assert.equal((await ve(u)).ql, undefined);
    await c.query("UPDATE users SET manager_id='ql2' WHERE id='nv2'");               // đổi cấp trên trong OKR thì vé sau đổi theo
    assert.deepEqual((await ve('ql1')).ql, ['nv1']);
    assert.deepEqual((await ve('ql2')).ql.sort(), ['nv2', 'nv3']);
  } finally { await c.end(); }
});

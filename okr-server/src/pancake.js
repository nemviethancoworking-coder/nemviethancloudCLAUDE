/**
 * Nút Pancake trong mục Check gọi khách (v29): bấm vào là mở đúng hội thoại của khách trên Pancake.
 *  - Sheet chỉ có tên và số điện thoại, nên máy chủ lấy danh sách khách của từng trang qua API chính thức của Pancake
 *    (https://developer.pancake.biz, mục page_customers) rồi cất cặp số điện thoại ↔ hội thoại vào bảng pancake_contacts. 10 phút cập nhật một lần.
 *  - Nút gửi POST /pancake {pk: vé, s: số, t: tên}. Vé do web app Apps Script ký bằng CALL_SECRET sau khi đã đăng nhập; số điện thoại nằm trong thân yêu cầu nên không lọt vào nhật ký Nginx.
 *  - Tìm thấy thì chuyển sang https://pancake.vn/<trang>?c_id=<trang>_<khách>; không thì hiện trang nhỏ để chép số và tự tìm.
 * Cấu hình: PANCAKE_TOKENS = "<mã trang>:<page_access_token>,..." trong .env, do `PANCAKE=1 install.sh` tạo.
 */
'use strict';
const crypto = require('crypto');

const PAGE_SIZE = 100, DAY = 86400, WINDOW = 30 * DAY, HISTORY = 150 * DAY, OVERLAP = 3600, DEEP = 45 * DAY, EVERY = 10 * 60e3, PARALLEL = 3, MAX_PAGES = 1000;
const TOKEN_RE = /^([\w-]{3,60}):([\w.-]{20,2000})$/;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pancake_contacts (phone text NOT NULL, page_id text NOT NULL, psid text NOT NULL, name text NOT NULL DEFAULT '', updated_at text NOT NULL DEFAULT '', PRIMARY KEY (phone, page_id, psid));
CREATE TABLE IF NOT EXISTS pancake_sync (page_id text PRIMARY KEY, until_ts bigint NOT NULL DEFAULT 0);
`;
/** Đưa số về dạng 0xxxxxxxxx; không phải số điện thoại thì trả ''. */
function normPhone(v) {
  let s = String(v == null ? '' : v).replace(/\D/g, '');
  if (s.startsWith('0084')) s = s.slice(2);
  if (s.startsWith('84') && s.length >= 11) s = '0' + s.slice(2).replace(/^0/, '');
  else if (s.length === 9 && s[0] !== '0') s = '0' + s;
  return /^0\d{8,10}$/.test(s) ? s : '';
}
/** Số của một khách: số Pancake nhận ra trong tin nhắn, và số nhân viên ghi trong Ghi chú (phần lớn khách "UID Real" chỉ có số ở đây). */
function phonesOf(c) {
  const arr = x => Array.isArray(x) ? x : [];
  const notes = arr(c.notes).map(n => String(n && typeof n === 'object' ? n.message || '' : n || '')).join('\n');
  return [...new Set([...arr(c.phone_numbers).map(x => normPhone(x && typeof x === 'object' ? x.phone_number : x)),
    ...(notes.match(/(?<!\d)(?:\+?84|0)(?:[ .-]?\d){9}(?!\d)/g) || []).map(normPhone)])].filter(Boolean);
}
const normName = s => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const parseTokens = s => String(s || '').split(',').map(x => TOKEN_RE.exec(x.trim())).filter(Boolean).map(m => ({ id: m[1], token: m[2] }));
const linkOf = c => 'https://pancake.vn/' + encodeURIComponent(c.page_id) + '?c_id=' + encodeURIComponent(c.page_id + '_' + c.psid);

async function getJson(u, opt) {
  const r = await fetch(u, { ...opt, signal: AbortSignal.timeout(60e3) });
  let j = null; try { j = await r.json(); } catch (e) { /* báo lỗi theo mã HTTP ở dưới */ }
  if (r.ok && j && j.success !== false) return j;
  const e = new Error('Pancake báo lỗi ' + (r.ok ? (j && (j.error_code || j.message)) || 'không rõ' : 'HTTP ' + r.status)); e.status = r.status; throw e;   // không kèm URL vì URL có mã kết nối
}

function makePancake({ tokens, secret, pool, api, gap = 260, log = console.log }) {
  api = api || 'https://pages.fm/api';
  const pages = parseTokens(tokens), on = pages.length > 0 && String(secret || '').length >= 32;
  const state = { lastRun: null, errors: {} };
  const deepAt = new Map();
  let running = false;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const sign = body => crypto.createHmac('sha256', secret).update('pk|' + body).digest('base64url');

  async function fetchPage(pg, since, until, n) {
    const q = new URLSearchParams({ page_access_token: pg.token, since, until, page_number: n, page_size: PAGE_SIZE, order_by: 'updated_at', fields: 'psid,name,phone_numbers,updated_at,notes{message}' });
    for (let i = 0; ; i++) {
      await wait(gap * (i ? 8 * i : 1));                                                       // Pancake giới hạn 5 lượt/giây cho mỗi trang
      try { return (await getJson(api + '/public_api/v1/pages/' + encodeURIComponent(pg.id) + '/page_customers?' + q)).customers || []; }
      catch (e) { if (i >= 3 || !(e.status === 429 || e.status >= 500 || !e.status)) throw e; }
    }
  }
  async function save(pg, list) {
    const rows = new Map();
    for (const c of list) for (const phone of phonesOf(c)) {
      const psid = String(c.psid || '');
      if (/^[\w-]{1,80}$/.test(psid)) rows.set(phone + '|' + psid, [phone, psid, String(c.name || '').replace(/\0/g, ''), String(c.updated_at || '')]);
    }
    const v = [...rows.values()];
    if (v.length) await pool.query(`INSERT INTO pancake_contacts(phone,page_id,psid,name,updated_at) SELECT p,$1,s,n,u FROM unnest($2::text[],$3::text[],$4::text[],$5::text[]) AS t(p,s,n,u)
      ON CONFLICT (phone,page_id,psid) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at`, [pg.id, ...[0, 1, 2, 3].map(i => v.map(r => r[i]))]);
  }
  async function syncPage(pg, now) {
    const key = pg.id + '#2';                                                                  // #2: lấy lại từ đầu vì bản đầu chưa đọc số trong Ghi chú
    const r = (await pool.query('SELECT until_ts FROM pancake_sync WHERE page_id=$1', [key])).rows[0];
    const deep = now - (deepAt.get(pg.id) || 0) >= DAY;                                        // mỗi ngày quét lại 45 ngày, phòng khi thêm ghi chú không làm đổi ngày cập nhật
    let since = r ? Math.min(Number(r.until_ts) - OVERLAP, deep ? now - DEEP : now) : now - HISTORY;
    while (since < now) {                                                                      // từng khoảng 30 ngày; xong khoảng nào ghi lại khoảng đó, lỗi giữa chừng thì lần sau làm tiếp
      const until = Math.min(since + WINDOW, now);
      for (let n = 1; ; n++) {
        const list = await fetchPage(pg, since, until, n);
        await save(pg, list);
        if (list.length < PAGE_SIZE) break;
        if (n >= MAX_PAGES) throw new Error('Quá nhiều khách trong một khoảng thời gian');
      }
      await pool.query('INSERT INTO pancake_sync(page_id,until_ts) VALUES($1,$2) ON CONFLICT (page_id) DO UPDATE SET until_ts=GREATEST(pancake_sync.until_ts, excluded.until_ts)', [key, until]);
      since = until;
    }
    deepAt.set(pg.id, now);
  }
  async function run(now = Math.floor(Date.now() / 1000)) {
    if (!on || running) return;
    running = true;
    const todo = [...pages], errors = {};
    try {
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let pg; (pg = todo.shift());) try { await syncPage(pg, now); } catch (e) { errors[pg.id] = e.message; }
      }));
    } finally { running = false; state.errors = errors; state.lastRun = new Date().toISOString(); }
    const bad = Object.entries(errors);
    if (bad.length) log('Pancake: lỗi ở ' + bad.length + ' trang: ' + bad.map(x => x.join(' ')).join('; '));
  }

  /** Nhiều hội thoại cùng số: ưu tiên trùng tên với sheet, rồi tới hội thoại mới cập nhật nhất. */
  async function find(phone, name) {
    const rows = (await pool.query('SELECT page_id, psid, name FROM pancake_contacts WHERE phone=$1 ORDER BY updated_at DESC', [phone])).rows;
    return rows.find(r => normName(r.name) === normName(name)) || rows[0] || null;
  }
  function valid(ticket) {
    const m = /^([\w-]{10,300})\.([\w-]{43})$/.exec(String(ticket || ''));
    if (String(secret || '').length < 32 || !m || !crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign(m[1])))) return false;
    try { return JSON.parse(Buffer.from(m[1], 'base64url')).het * 1000 > Date.now(); } catch (e) { return false; }
  }
  const page = (res, code, title, text, phone) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    res.end('<!doctype html><html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>'
      + '<style>body{font:16px/1.5 system-ui,sans-serif;background:#eef1f6;color:#16243a;margin:0;padding:12vh 16px}main{max-width:440px;margin:auto;background:#fff;border:1px solid #d9dfe9;border-radius:12px;padding:24px}h1{font-size:20px;margin:0 0 8px}p{margin:0 0 16px}button{font:inherit;font-weight:600;min-height:44px;padding:0 18px;border:0;border-radius:8px;background:#0b6b4b;color:#fff;cursor:pointer}</style>'
      + '<main><h1>' + title + '</h1><p>' + text + '</p>'
      + (phone ? '<button onclick="var d=function(){location.href=\'https://pancake.vn/multi_pages\'};navigator.clipboard?navigator.clipboard.writeText(\'' + phone + '\').then(d,d):d()">Chép số và mở Pancake</button>' : '') + '</main></html>');
  };
  /** POST /pancake (form): chuyển sang hội thoại của khách. */
  async function open(res, form) {
    if (!valid(form.get('pk'))) return page(res, 403, 'Link đã hết hạn', 'Hãy quay lại mục Check gọi khách, bấm Tải lại rồi bấm Pancake lần nữa.');
    const phone = normPhone(form.get('s'));
    if (!phone) return page(res, 404, 'Không mở được hội thoại', 'Khách này không có số điện thoại hợp lệ.');
    const c = on ? await find(phone, form.get('t')) : null;
    if (!c) return page(res, 404, 'Chưa tìm thấy hội thoại', (on ? 'Chưa ghép được số ' + phone + ' với hội thoại nào.' : 'Máy chủ chưa được nối với Pancake.') + ' Bạn có thể chép số rồi dán vào ô Tìm kiếm của Pancake.', phone);
    res.writeHead(303, { Location: linkOf(c), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
  }
  async function status() {
    const r = (await pool.query('SELECT count(DISTINCT phone)::int AS phones, count(DISTINCT page_id)::int AS pages FROM pancake_contacts')).rows[0];
    return { on, running, pages: pages.length, ...state, phones: r.phones, pagesWithPhones: r.pages };
  }
  function start() { if (on) { setTimeout(run, 20e3).unref(); setInterval(run, EVERY).unref(); } }
  return { on, run, find, open, valid, status, start, sign };
}

/** Lệnh cài đặt: dùng mã tài khoản (một lần, không lưu) để lấy page_access_token của các trang. create = tạo mã cho trang chưa có. */
async function collectTokens(userToken, { api = 'https://pages.fm/api', create = false } = {}) {
  const q = new URLSearchParams({ access_token: userToken, fields: 'activated{id,name,settings{page_access_token}}' });
  const j = await getJson(api + '/v1/pages?' + q), src = j.categorized || j.pages || {};
  const list = Array.isArray(src) ? src : src.activated || [], ok = [], missing = [];
  for (const p of list) {
    let t = p.settings && p.settings.page_access_token;
    if (!t && create) try {
      const g = await getJson(api + '/v1/pages/' + encodeURIComponent(p.id) + '/generate_page_access_token?' + new URLSearchParams({ access_token: userToken }), { method: 'POST' });
      t = g.page_access_token || (g.data && g.data.page_access_token);
    } catch (e) { /* không phải quản trị viên của trang: tính là thiếu */ }
    (t && TOKEN_RE.test(p.id + ':' + t) ? ok : missing).push({ id: String(p.id), name: String(p.name || p.id), token: t });
  }
  return { ok, missing, line: ok.map(p => p.id + ':' + p.token).join(',') };
}
module.exports = { makePancake, collectTokens, normPhone, phonesOf, parseTokens, SCHEMA };

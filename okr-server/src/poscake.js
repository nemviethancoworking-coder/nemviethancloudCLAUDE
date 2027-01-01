/**
 * Trạng thái đơn POSCake cạnh số điện thoại trong mục Check gọi khách (v31).
 *  - Lấy đơn của cửa hàng qua Open API chính thức (https://pos.pancake.vn/developers/api), cất vào bảng pos_orders: chỉ mã đơn, số điện thoại và trạng thái.
 *    10 phút lấy phần mới một lần; lần đầu lấy ngược từ hôm nay về năm 2018, mỗi khoảng 30 ngày.
 *  - Web app gọi POST /don {pk: vé (src/pancake.js), ds: [số]}. Người dùng chốt: có ít nhất một đơn đã qua bước Mới (kể cả gửi, nhận, hoàn, huỷ) là "Đã xác nhận";
 *    chỉ có đơn mới là "Mới"; chưa có đơn là "NOPE". Đơn đã xoá không tính.
 * Cấu hình trong .env: POSCAKE_KEY (mã chỉ đọc), POSCAKE_SHOP. Tạo bằng `POSCAKE=1 install.sh`.
 */
'use strict';
const { normPhone } = require('./pancake');

const DAY = 86400, WINDOW = 30 * DAY, START = Date.UTC(2018, 0, 1) / 1000, OVERLAP = 3600, DEEP = 45 * DAY, EVERY = 10 * 60e3, PAGE_SIZE = 100, PARALLEL = 4;
const NEW = [0, 17], DELETED = 7;                                     // 0 Mới, 17 Chờ xác nhận; mọi trạng thái còn lại là đã qua bước Mới
const SCHEMA = `
CREATE TABLE IF NOT EXISTS pos_orders (shop_id text NOT NULL, order_id text NOT NULL, phones text[] NOT NULL, status int NOT NULL, PRIMARY KEY (shop_id, order_id));
DROP INDEX IF EXISTS pos_orders_phones;
CREATE TABLE IF NOT EXISTS pos_sync (shop_id text PRIMARY KEY, from_ts bigint NOT NULL, until_ts bigint NOT NULL);
`;

module.exports = function makePoscake({ key, shop, pool, api, start = START, gap = 150, log = console.log }) {
  api = api || 'https://pos.pages.fm/api/v1';
  const on = /^[\w.-]{10,2000}$/.test(key || '') && /^\d{1,20}$/.test(shop || '');
  const state = { lastRun: null, error: '' };
  let running = false, deepAt = 0, slim = true;
  const wait = ms => new Promise(r => setTimeout(r, ms));

  async function request(since, until, n) {
    const q = new URLSearchParams({ api_key: key, page_number: n, page_size: PAGE_SIZE, updateStatus: 'updated_at', startDateTime: since, endDateTime: until, include_removed: 1 });
    if (slim) for (const f of ['id', 'status', 'bill_phone_number', 'shipping_address', 'updated_at']) q.append('fields[]', f);
    for (let i = 0; ; i++) {
      await wait(gap * (i ? 10 * i : 1));
      let r, j = null;
      try {
        r = await fetch(api + '/shops/' + shop + '/orders?' + q, { signal: AbortSignal.timeout(90e3) });
        try { j = await r.json(); } catch (e) { /* báo lỗi theo mã HTTP ở dưới */ }
        if (r.ok && j && j.success !== false && Array.isArray(j.data)) return j;
      } catch (e) { if (i >= 3) throw new Error('Không kết nối được POSCake'); continue; }
      const code = j && j.error_code;
      if (i >= 3 || code === 109 || !(r.status === 429 || r.status >= 500)) throw new Error('POSCake báo lỗi ' + (code || 'HTTP ' + r.status));   // không kèm URL vì URL có mã
    }
  }
  async function getPage(since, until, n) {
    let j = await request(since, until, n);
    if (slim && j.data.length && (j.data[0].status === undefined || j.data[0].id === undefined)) { slim = false; j = await request(since, until, n); }
    if (j.data.length && (j.data[0].status === undefined || j.data[0].id === undefined)) throw new Error('POSCake trả thiếu trạng thái đơn');
    return j;
  }
  async function save(list) {
    const ids = [], st = [], ph = [], seen = new Set();
    for (const o of list) {
      const id = String(o.id);
      if (seen.has(id) || !Number.isInteger(Number(o.status))) continue;
      seen.add(id); ids.push(id); st.push(Number(o.status));
      ph.push([...new Set([normPhone(o.bill_phone_number), normPhone(o.shipping_address && o.shipping_address.phone_number)])].filter(Boolean).join(','));
    }
    if (ids.length) await pool.query(`INSERT INTO pos_orders(shop_id,order_id,status,phones) SELECT $1,i,s,CASE WHEN p='' THEN '{}'::text[] ELSE string_to_array(p,',') END FROM unnest($2::text[],$3::int[],$4::text[]) AS t(i,s,p)
      ON CONFLICT (shop_id,order_id) DO UPDATE SET status=excluded.status, phones=excluded.phones`, [shop, ids, st, ph]);
  }
  /** Đọc trang cuối trước: đơn vừa sửa rơi khỏi khoảng thời gian thì các đơn sau dồn lên trang chưa đọc, không bị sót. */
  async function span(since, until) {
    const first = await getPage(since, until, 1), todo = [];
    for (let n = 2; n <= (Number(first.total_pages) || 1); n++) todo.push(n);
    await Promise.all(Array.from({ length: PARALLEL }, async () => { for (let n; (n = todo.pop());) await save((await getPage(since, until, n)).data); }));
    await save(first.data);
    if (Number(first.total_pages) > 1) await save((await getPage(since, until, 1)).data);
  }
  const cursor = async () => (await pool.query('SELECT from_ts::float8 AS f, until_ts::float8 AS u FROM pos_sync WHERE shop_id=$1', [shop])).rows[0];
  async function run(now = Math.floor(Date.now() / 1000)) {
    if (!on || running) return;
    running = true;
    try {
      const c = await cursor(), deep = now - deepAt >= DAY;                                   // mỗi ngày quét lại 45 ngày gần nhất
      await span(c ? Math.min(c.u - OVERLAP, deep ? now - DEEP : now) : now - WINDOW, now);
      await pool.query('INSERT INTO pos_sync(shop_id,from_ts,until_ts) VALUES($1,$2,$3) ON CONFLICT (shop_id) DO UPDATE SET until_ts=excluded.until_ts', [shop, now - WINDOW, now]);
      deepAt = now;
      for (let from = c ? c.f : now - WINDOW; from > start;) {
        const to = Math.max(start, from - WINDOW);
        await span(to, from);
        await pool.query('UPDATE pos_sync SET from_ts=$2 WHERE shop_id=$1', [shop, to]);
        from = to;
      }
      state.error = '';
    } catch (e) { state.error = e.message; log('POSCake: ' + e.message); }
    finally { running = false; state.lastRun = new Date().toISOString(); }
  }

  /** du = đã lấy đủ mọi đơn cũ; chưa đủ thì web app chưa được ghi NOPE. */
  async function lookup(list) {
    const ds = [...new Set((Array.isArray(list) ? list : []).slice(0, 20000).map(String))], by = new Map();
    for (const s of ds) { const p = normPhone(s); if (p) by.set(p, [...(by.get(p) || []), s]); }
    const c = on ? await cursor() : null, out = { ok: true, on, du: !!c && c.f <= start, moi: [], xn: [] };
    if (!on || !by.size) return out;
    // Đọc lướt cả bảng rồi so số bằng bảng băm (khoảng 0,1 giây với 200.000 đơn). Dùng && với chỉ mục GIN thì mất vài giây khi hỏi hàng nghìn số.
    const rows = (await pool.query(`SELECT p, bool_or(status <> ALL($3::int[])) AS xn FROM pos_orders, unnest(phones) AS p
      WHERE shop_id=$1 AND status <> $4 AND p = ANY($2::text[]) GROUP BY p`, [shop, [...by.keys()], NEW, DELETED])).rows;
    for (const r of rows) out[r.xn ? 'xn' : 'moi'].push(...by.get(r.p));
    return out;
  }
  async function status() {
    const c = on ? await cursor() : null, n = (await pool.query('SELECT count(*)::int AS n, count(*) FILTER (WHERE status = ANY($1::int[]))::int AS moi FROM pos_orders WHERE shop_id=$2', [NEW, shop || ''])).rows[0];
    return { on, running, ...state, orders: n.n, moi: n.moi, du: !!c && c.f <= start, from: c ? new Date(c.f * 1000).toISOString().slice(0, 10) : '' };
  }
  /** Lệnh cài đặt: thử mã, trả tổng số đơn. */
  const check = async () => { if (!on) throw new Error('Mã không đúng dạng'); const now = Math.floor(Date.now() / 1000); return Number((await getPage(now - DAY, now, 1)).total_entries) || 0; };
  function begin() { if (on) { setTimeout(run, 25e3).unref(); setInterval(run, EVERY).unref(); } }
  return { on, run, lookup, status, check, start: begin };
};
module.exports.SCHEMA = SCHEMA;

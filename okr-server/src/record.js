/**
 * Ghi âm cuộc gọi (v28): tải ghi âm của Mitek về VPS để giữ lâu dài, và phát ngay trong mục Check gọi khách.
 * Mitek chỉ giữ file khoảng 2 ngày và nén kiểu trình duyệt không phát được, nên phải đi qua máy chủ này.
 *  - Mỗi 30 phút hỏi web app Apps Script danh sách cuộc có nói chuyện trong vài ngày gần nhất (yêu cầu ký bằng CALL_SECRET), tải file chưa có.
 *  - Lưu nguyên bản nén (khoảng 1,6 KB/giây), khi phát mới giải nén ra WAV PCM.
 *  - Link phát ?ga=<nội dung>.<chữ ký> do web app ký sau khi đã kiểm tra người xem được khách đó; hết hạn sau vài giờ.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { toPlayable, hasAudio } = require('./gsm');

const PATH_RE = /^20\d\d\/\d\d\/\d\d\/[A-Za-z0-9][A-Za-z0-9._-]{5,150}\.wav$/i;      // năm/tháng/ngày/tên file, không có thư mục khác
const MAX_BYTES = 30e6, MIN_FREE = 2e9, EVERY = 30 * 60e3, PARALLEL = 3, CACHE_BYTES = 30e6;

module.exports = function makeRecord({ url, secret, dir, base, minFree = MIN_FREE, log = console.log }) {
  const on = /^https?:\/\//.test(url || '') && String(secret || '').length >= 32 && !!dir;
  base = base || 'https://rec-mipbx68.mipbx.vn/';
  const state = { lastRun: null, error: '', added: 0, missing: 0 };
  const misses = new Map(), pending = new Map(), cache = new Map();
  let running = false;

  const sign = (kind, body) => crypto.createHmac('sha256', secret).update(kind + '|' + body).digest('base64url');
  const fileOf = p => path.join(dir, p);

  async function get(u, max) {
    const r = await fetch(u, { signal: AbortSignal.timeout(90e3) });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    if (Number(r.headers.get('content-length')) > max) throw new Error('File quá lớn');
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length > max) throw new Error('File quá lớn');
    return b;
  }
  async function room() {
    const s = await fs.promises.statfs(dir);
    return s.bavail * s.bsize;
  }
  /** Lấy file từ kho; chưa có thì tải của Mitek rồi cất. Hai yêu cầu cùng lúc chỉ tải một lần. */
  function load(p) {
    if (pending.has(p)) return pending.get(p);
    const job = (async () => {
      try { return await fs.promises.readFile(fileOf(p)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const b = await get(base + p, MAX_BYTES);
      if (!hasAudio(b)) { const e = new Error('Ghi âm trống'); e.status = 404; throw e; }
      try {
        if (await room() >= minFree) {
          const f = fileOf(p), tmp = f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
          await fs.promises.mkdir(path.dirname(f), { recursive: true });
          await fs.promises.writeFile(tmp, b); await fs.promises.rename(tmp, f);
        } else state.error = 'Ổ đĩa gần đầy, tạm dừng lưu ghi âm.';
      } catch (e) { state.error = 'Không lưu được ghi âm: ' + e.message; }              // vẫn phát được dù không cất được
      return b;
    })().finally(() => pending.delete(p));
    pending.set(p, job);
    return job;
  }

  async function list(now = Date.now()) {
    const body = Buffer.from(JSON.stringify({ het: Math.floor(now / 1000) + 120 })).toString('base64url');
    const b = await get(url + (url.includes('?') ? '&' : '?') + 'dsga=' + body + '.' + sign('dsga', body), 5e6);
    let j; try { j = JSON.parse(b.toString('utf8')); } catch (e) { throw new Error('Web app gọi khách chưa trả danh sách ghi âm.'); }
    if (!j.ok || !Array.isArray(j.ds)) throw new Error(j.loi || 'Web app gọi khách không trả danh sách ghi âm.');
    return [...new Set(j.ds.filter(p => PATH_RE.test(p)))];
  }
  /** Một lượt tải các ghi âm còn thiếu. */
  async function run() {
    if (!on || running) return state;
    running = true;
    const t = { added: 0, missing: 0 };
    try {
      state.error = '';
      await fs.promises.mkdir(dir, { recursive: true });
      const all = await list(), keep = new Set(all), todo = [];
      for (const p of misses.keys()) if (!keep.has(p)) misses.delete(p);
      for (const p of all) {
        if ((misses.get(p) || 0) >= 3) { t.missing++; continue; }                        // Mitek đã xoá: thử 3 lượt rồi thôi
        try { await fs.promises.access(fileOf(p)); } catch (e) { todo.push(p); }
      }
      todo.sort();                                                                       // cũ nhất trước, vì Mitek sắp xoá
      if (todo.length && await room() < minFree) throw new Error('Ổ đĩa gần đầy, tạm dừng lưu ghi âm.');
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let p; (p = todo.shift());) {
          try { await load(p); t.added++; } catch (e) { if (e.status === 404) { misses.set(p, (misses.get(p) || 0) + 1); t.missing++; } else state.error = e.message; }
        }
      }));
    } catch (e) { state.error = e.message; }
    finally { running = false; Object.assign(state, t, { lastRun: new Date().toISOString() }); }
    if (t.added || state.error) log('Ghi âm: thêm ' + t.added + ', không còn trên Mitek ' + t.missing + (state.error ? ', lỗi: ' + state.error : ''));
    return state;
  }

  async function playable(p) {
    const c = cache.get(p);
    if (c) { cache.delete(p); cache.set(p, c); return c; }
    const b = toPlayable(await load(p));
    cache.set(p, b);
    let total = 0; for (const x of cache.values()) total += x.length;
    for (const [k, x] of cache) { if (total <= CACHE_BYTES || k === p) break; cache.delete(k); total -= x.length; }
    if (b.length > CACHE_BYTES) cache.delete(p);
    return b;
  }
  /** GET ?ga=<vé>: phát một ghi âm, có hỗ trợ tua (Range). */
  async function serve(req, res, ticket) {
    const fail = (code, msg) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(msg); };
    const m = /^([\w-]{20,600})\.([\w-]{43})$/.exec(String(ticket || ''));
    if (!on || !m || !crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(sign('ga', m[1])))) return fail(403, 'Link ghi âm không hợp lệ.');
    let v; try { v = JSON.parse(Buffer.from(m[1], 'base64url')); } catch (e) { return fail(403, 'Link ghi âm không hợp lệ.'); }
    if (!(v.het * 1000 > Date.now())) return fail(403, 'Link ghi âm đã hết hạn.');
    if (!PATH_RE.test(String(v.p))) return fail(403, 'Link ghi âm không hợp lệ.');
    let b;
    try { b = await playable(v.p); } catch (e) { return e.status === 404 ? fail(404, 'Ghi âm không còn trên Mitek.') : fail(502, 'Chưa lấy được ghi âm từ Mitek.'); }
    const h = { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' };
    const r = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
    if (r && (r[1] || r[2])) {
      const from = r[1] ? Number(r[1]) : Math.max(0, b.length - Number(r[2])), to = r[1] && r[2] ? Math.min(Number(r[2]), b.length - 1) : b.length - 1;
      if (from > to) { res.writeHead(416, { 'Content-Range': 'bytes */' + b.length }); return res.end(); }
      res.writeHead(206, { ...h, 'Content-Range': 'bytes ' + from + '-' + to + '/' + b.length, 'Content-Length': to - from + 1 });
      return res.end(b.subarray(from, to + 1));
    }
    res.writeHead(200, { ...h, 'Content-Length': b.length });
    res.end(b);
  }

  async function status() {
    const out = { on, running, ...state, files: 0, bytes: 0, from: '', to: '', free: 0 };
    if (!on) return out;
    try {
      out.free = await room();
      for (const f of (await fs.promises.readdir(dir, { recursive: true })).sort()) {
        const p = f.split(path.sep).join('/');
        if (!PATH_RE.test(p)) continue;
        out.files++; out.bytes += (await fs.promises.stat(fileOf(p))).size;
        out.from = out.from || p.slice(0, 10); out.to = p.slice(0, 10);
      }
    } catch (e) { out.error = out.error || e.message; }
    return out;
  }
  function start() {
    if (!on) return;
    setTimeout(run, 15e3).unref(); setInterval(run, EVERY).unref();
  }
  return { on, run, serve, status, start, sign };
};

/**
 * Giải nén ghi âm tổng đài Mitek (WAV kiểu 0x31 = GSM 06.10 của Microsoft, 8 kHz, 13 kbit/giây) ra WAV PCM 16 bit, vì trình duyệt không phát được kiểu này.
 * Viết theo chuẩn ETSI GSM 06.10 (số nguyên 16 bit có bão hoà), không cần ffmpeg vì ảnh Docker đang dùng không có.
 */
'use strict';
const FAC = [18431, 20479, 22527, 24575, 26623, 28671, 30719, 32767];
const QLB = [3277, 11469, 21299, 32767];
const LAR_BITS = [6, 6, 5, 5, 4, 4, 3, 3];
const LAR_B = [0, 0, 2048, -2560, 94, -1792, -341, -1144];
const LAR_MIC = [-32, -32, -16, -16, -8, -8, -4, -4];
const LAR_INVA = [13107, 13107, 13107, 13107, 19223, 17476, 31454, 29708];
const BLOCK = 65, BLOCK_SAMPLES = 320, RATE = 8000;

const sat = x => (x > 32767 ? 32767 : x < -32768 ? -32768 : x);
const multR = (a, b) => (a === -32768 && b === -32768 ? 32767 : (a * b + 16384) >> 15);

/** Giải nén các khối 65 byte (mỗi khối 2 khung 20 ms), ghi PCM vào out từ vị trí at. */
function decodeBlocks(data, out, at) {
  const dp = new Int16Array(280), v = new Int16Array(9), rp = new Int16Array(8);
  let prevLar = new Int16Array(8), lar = new Int16Array(8), nrp = 40, msr = 0;
  let pos = 0;                                                                     // vị trí bit, bit thấp trước
  const bits = n => { let r = 0; for (let i = 0; i < n; i++, pos++) r |= ((data[pos >> 3] >> (pos & 7)) & 1) << i; return r; };
  const erp = new Int16Array(40), xMc = new Int16Array(13);
  const frames = Math.floor(data.length / BLOCK) * 2;
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < 8; i++) {
      const t = sat(((bits(LAR_BITS[i]) + LAR_MIC[i]) << 10) - (LAR_B[i] << 1)), u = multR(LAR_INVA[i], t);
      lar[i] = sat(u + u);
    }
    for (let s = 0; s < 4; s++) {
      const nc = bits(7), bc = bits(2), mc = bits(2), xmaxc = bits(6);
      for (let i = 0; i < 13; i++) xMc[i] = bits(3);
      let exp = xmaxc > 15 ? (xmaxc >> 3) - 1 : 0, mant = xmaxc - (exp << 3);
      if (mant === 0) { exp = -4; mant = 7; } else { while (mant <= 7) { mant = (mant << 1) | 1; exp--; } mant -= 8; }
      const sh = 6 - exp, rnd = sh > 0 ? 1 << (sh - 1) : 0;
      erp.fill(0);
      for (let i = 0; i < 13; i++) erp[mc + 3 * i] = sat(multR(FAC[mant], ((xMc[i] << 1) - 7) << 12) + rnd) >> sh;
      if (nc >= 40 && nc <= 120) nrp = nc;
      const b = QLB[bc], o = 120 + s * 40;
      for (let k = 0; k < 40; k++) dp[o + k] = sat(erp[k] + multR(b, dp[o + k - nrp]));
    }
    for (let k = 0; k < 160; k++) {
      if (k === 0 || k === 13 || k === 27 || k === 40) {
        for (let i = 0; i < 8; i++) {
          const a = prevLar[i], c = lar[i];
          const l = k === 0 ? sat(sat((a >> 2) + (c >> 2)) + (a >> 1)) : k === 13 ? sat((a >> 1) + (c >> 1)) : k === 27 ? sat(sat((a >> 2) + (c >> 2)) + (c >> 1)) : c;
          const m = l === -32768 ? 32767 : Math.abs(l), r = m < 11059 ? m << 1 : m < 20070 ? m + 11059 : sat((m >> 2) + 26112);
          rp[i] = l < 0 ? -r : r;
        }
      }
      let sri = dp[120 + k];
      for (let i = 7; i >= 0; i--) { sri = sat(sri - multR(rp[i], v[i])); v[i + 1] = sat(v[i] + multR(rp[i], sri)); }
      v[0] = sri;
      msr = sat(sri + multR(msr, 28180));
      out.writeInt16LE(sat(msr + msr) & ~7, at); at += 2;
    }
    dp.copyWithin(0, 160, 280);
    const t = prevLar; prevLar = lar; lar = t;
  }
}

/** Đọc các mục của file WAV: { format, data, samples }. Trả về null nếu không phải WAV. */
function parseWav(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let p = 12, format = 0, samples = 0;
  while (p + 8 <= buf.length) {
    const id = buf.toString('latin1', p, p + 4), size = buf.readUInt32LE(p + 4), at = p + 8;
    if (id === 'fmt ' && at + 2 <= buf.length) format = buf.readUInt16LE(at);
    else if (id === 'fact' && at + 4 <= buf.length) samples = buf.readUInt32LE(at);
    else if (id === 'data') return { format, samples, data: buf.subarray(at, Math.min(buf.length, at + size)) };
    p = at + size + (size & 1);
  }
  return null;
}

/** File ghi âm có tiếng không (cuộc không nghe máy chỉ có phần đầu file). */
const hasAudio = buf => { const w = parseWav(buf); return !!w && w.data.length >= BLOCK; };

/** Đổi sang WAV PCM 16 bit. File đã là kiểu khác thì giữ nguyên. */
function toPlayable(buf) {
  const w = parseWav(buf);
  if (!w || w.format !== 0x31) return buf;
  const n = Math.floor(w.data.length / BLOCK) * BLOCK_SAMPLES * 2, out = Buffer.alloc(44 + n);
  out.write('RIFF', 0, 'latin1'); out.writeUInt32LE(36 + n, 4); out.write('WAVEfmt ', 8, 'latin1');
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36, 'latin1'); out.writeUInt32LE(n, 40);
  decodeBlocks(w.data, out, 44);
  return out;
}
module.exports = { toPlayable, hasAudio, parseWav };

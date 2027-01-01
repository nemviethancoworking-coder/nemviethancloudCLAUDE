/**
 * Module Check gọi khách (v25): cấp vé đăng nhập một lần cho web app Apps Script "WEB APP CHECK GOI KHACH".
 * App OKR mở web app đó trong khung nhúng, kèm vé. Vé = <nội dung base64url>.<HMAC-SHA256 base64url>, sống 2 phút, web app chỉ nhận một lần.
 * Vé chỉ nói "đây là tài khoản OKR nào"; quyền xem khách do tab WEBAPP NHÂN VIÊN của sheet quyết định.
 * v27: vé của tài khoản vai trò Quản lý kèm `ql` = tên đăng nhập các nhân sự dưới quyền; web app chỉ cho họ xem thêm khách của đúng những người này.
 * Cần 2 biến môi trường: CALL_APP_URL (link /exec) và CALL_SECRET (trùng thuộc tính OKR_BI_MAT bên Apps Script). Thiếu thì module tắt, phần còn lại chạy bình thường.
 */
'use strict';
const crypto = require('crypto');

const TICKET_SECONDS = 120;

module.exports = function makeCall({ url, secret, AppError }) {
  const on = /^https?:\/\//.test(url || '') && String(secret || '').length >= 32;
  return {
    on,
    ticketUrl(user, team = [], now = Date.now()) {
      if (!on) throw new AppError('Module Check gọi khách chưa được cài trên máy chủ.');
      const body = Buffer.from(JSON.stringify({
        u: user.username, n: user.name, het: Math.floor(now / 1000) + TICKET_SECONDS, ma: crypto.randomBytes(12).toString('hex'),
        ...(team.length ? { ql: team } : {}),
      })).toString('base64url');
      const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
      return url + (url.includes('?') ? '&' : '?') + 've=' + body + '.' + sig;
    },
  };
};

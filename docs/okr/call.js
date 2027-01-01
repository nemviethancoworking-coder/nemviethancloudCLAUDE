/* ============================================================
   MODULE CHECK GỌI KHÁCH (v25) — chạy trong app OKR Weekly
   Nhúng web app Apps Script "Check gọi khách" và tự đăng nhập bằng tài khoản OKR:
   xin máy chủ OKR một vé dùng một lần (?call=1), rồi mở khung nhúng bằng vé đó.
   Khung nhúng nằm NGOÀI #app: app vẽ lại #app liên tục, nếu để bên trong thì khung sẽ bị tải lại mỗi lần.
   ============================================================ */
const Call = (() => {
  let host = null, frame = null, owner = null, busy = false, seq = 0, lastTicket = 0;

  function ensureHost(){
    if(host) return;
    host = document.createElement('div');
    host.id = 'call-host';
    host.style.cssText = 'position:fixed;z-index:10;display:none;background:#eef1f6;overflow:hidden';
    document.body.appendChild(host);
    window.addEventListener('resize', place);
  }
  function message(text, retry){
    host.textContent = '';
    frame = null;
    const d = document.createElement('div');
    d.className = 'h-full flex flex-col items-center justify-center gap-3 p-6 text-center text-gray-500 text-sm';
    const p = document.createElement('p'); p.textContent = text; d.appendChild(p);
    if(retry){
      const b = document.createElement('button');
      b.className = 'btn btn-primary'; b.textContent = 'Mở lại'; b.onclick = open;
      d.appendChild(b);
    }
    host.appendChild(d);
  }
  async function open(){
    if(busy) return;
    const mine = ++seq;
    busy = true; owner = session(); lastTicket = Date.now();
    message('Đang mở danh sách khách…');
    try {
      const u = apiUrl();
      const j = await apiFetch(u + (u.includes('?') ? '&' : '?') + 'call=1&t=' + Date.now() + '&token=' + encodeURIComponent(token()));
      if(mine !== seq) return;
      const f = document.createElement('iframe');
      f.title = 'Check gọi khách';
      f.style.cssText = 'width:100%;height:100%;border:0;display:block';
      f.src = j.url;
      host.textContent = ''; host.appendChild(f); frame = f;
    } catch(e){
      if(mine !== seq) return;
      if(e.auth){ forceLogout(e.message); return; }
      message(e.message || 'Không mở được danh sách khách.', true);
    } finally { if(mine === seq) busy = false; }
  }
  /** Đặt khung trùng với #content. Dùng offset* vì #content có hiệu ứng trượt lúc mới vẽ, getBoundingClientRect sẽ lệch. */
  function place(){
    const c = document.getElementById('content');
    if(!host || !c || host.style.display === 'none') return;
    let x = 0, y = 0;
    for(let e = c; e; e = e.offsetParent){ x += e.offsetLeft; y += e.offsetTop; }
    Object.assign(host.style, { left: x + 'px', top: y + 'px', width: c.offsetWidth + 'px', height: c.offsetHeight + 'px' });
  }
  /** Gọi sau mỗi lần app vẽ lại: hiện khung khi đang ở mục này, ẩn (không đóng) khi sang mục khác để quay lại là thấy ngay. */
  function sync(){
    const show = state.view === 'call' && !!session() && !!me();
    if(!show){ if(host) host.style.display = 'none'; return; }
    ensureHost();
    host.style.display = 'block';
    place();
    if(owner !== session()) { reset(); host.style.display = 'block'; place(); open(); }
  }
  function reset(){
    seq++; busy = false; owner = null; frame = null;
    if(host){ host.textContent = ''; host.style.display = 'none'; }
  }
  // Web app báo hết phiên (sau 6 giờ): xin vé mới. Chỉ nghe từ khung của Google, và không quá 1 lần mỗi 20 giây.
  window.addEventListener('message', e => {
    if(!e.data || e.data.checkGoi !== 'het-phien' || !frame) return;
    if(!/^https:\/\/([a-z0-9-]+\.)*(googleusercontent|google)\.com$/.test(e.origin) && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(e.origin)) return;
    if(Date.now() - lastTicket < 20000){ message('Chưa mở được danh sách khách. Bấm Mở lại để thử lần nữa.', true); return; }
    open();
  });
  return { view: () => '', sync, reset, reload: open };
})();

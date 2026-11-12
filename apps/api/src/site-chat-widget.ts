/**
 * The chat button a client puts on their own website with one `<script>` tag. Plain ES2017 in a
 * shadow root, so the host page's styles cannot break it and it cannot break the page. The visitor
 * id lives in the host site's localStorage; messages go through AERA's public chat routes.
 */
export function siteChatWidgetScript(input: { endpoint: string; channelId: string }): string {
  const config = JSON.stringify({ endpoint: input.endpoint, channel: input.channelId })
  // ASCII only: the host page may load the script in any encoding.
  return script(config).replace(
    /[\u0080-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function script(config: string): string {
  return `(function () {
  'use strict';
  var C = ${config};
  if (window['__aeraChat_' + C.channel]) return;
  window['__aeraChat_' + C.channel] = true;
  var ru = /^ru|^uk|^be|^kk/i.test(document.documentElement.lang || navigator.language || '');
  var T = ru ? {
    open: 'Написать нам', title: 'Напишите нам', lead: 'Менеджер ответит здесь же.',
    hello: 'Здравствуйте! Задайте вопрос, и мы ответим в этом окне.',
    name: 'Как к вам обращаться', phone: 'Телефон, если удобно', text: 'Сообщение',
    send: 'Отправить', close: 'Закрыть', failed: 'Не отправилось. Попробуйте ещё раз.',
    you: 'Вы', team: 'Менеджер'
  } : {
    open: 'Message us', title: 'Message us', lead: 'A manager will reply right here.',
    hello: 'Hello! Ask a question and we will reply in this window.',
    name: 'Your name', phone: 'Phone, optional', text: 'Message',
    send: 'Send', close: 'Close', failed: 'Not sent. Please try again.',
    you: 'You', team: 'Manager'
  };
  var KEY = 'aera-chat:' + C.channel;
  function store(get, value) {
    try { if (get) return JSON.parse(localStorage.getItem(KEY) || 'null'); localStorage.setItem(KEY, JSON.stringify(value)); } catch (e) {}
    return null;
  }
  var state = store(true) || {};
  if (!state.visitor || !/^[A-Za-z0-9_-]{22,64}$/.test(state.visitor)) {
    var bytes = new Uint8Array(18);
    (window.crypto || window.msCrypto).getRandomValues(bytes);
    state.visitor = btoa(String.fromCharCode.apply(null, Array.prototype.slice.call(bytes))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    state.seen = 0;
    store(false, state);
  }
  var host = document.createElement('div');
  host.setAttribute('data-aera-chat', '');
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  root.innerHTML = '<style>' +
    ':host{all:initial}*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif}' +
    '.b{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:56px;height:56px;border:0;border-radius:50%;background:#1c1c1e;color:#fff;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.22);display:grid;place-items:center;transition:transform .15s}' +
    '.b:hover{transform:scale(1.05)}.b svg{width:26px;height:26px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}' +
    '.n{position:absolute;top:-2px;right:-2px;min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:#e5484d;color:#fff;font-size:12px;font-weight:700;line-height:20px;text-align:center}' +
    '.p{position:fixed;right:20px;bottom:88px;z-index:2147483000;width:360px;max-width:calc(100vw - 32px);height:520px;max-height:calc(100vh - 120px);display:none;flex-direction:column;border-radius:18px;background:#fff;color:#1c1c1e;box-shadow:0 16px 48px rgba(0,0,0,.24);overflow:hidden}' +
    '.p.o{display:flex}.h{display:flex;align-items:flex-start;gap:12px;padding:16px 18px;background:#1c1c1e;color:#fff}.h div{flex:1}.h b{display:block;font-size:16px}.h small{opacity:.75;font-size:13px}' +
    '.x{border:0;background:transparent;color:#fff;font-size:22px;line-height:1;cursor:pointer;opacity:.8}.l{flex:1;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:8px;background:#f6f5f3}' +
    '.m{max-width:82%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word}.m.in{align-self:flex-end;background:#1c1c1e;color:#fff;border-bottom-right-radius:4px}.m.out{align-self:flex-start;background:#fff;box-shadow:0 0 0 1px #e7e5e1;border-bottom-left-radius:4px}' +
    '.m.hi{align-self:flex-start;background:#fff;box-shadow:0 0 0 1px #e7e5e1;color:#55524d}' +
    'form{display:grid;gap:8px;padding:12px;border-top:1px solid #e7e5e1;background:#fff}input,textarea{width:100%;padding:9px 11px;border:1px solid #dcd9d3;border-radius:10px;font-size:14px;color:#1c1c1e;background:#fff;outline:none}input:focus,textarea:focus{border-color:#1c1c1e}' +
    'textarea{resize:none;height:64px}.r{display:flex;gap:8px;align-items:center}.r span{flex:1;color:#c2410c;font-size:12px}.s{border:0;border-radius:10px;padding:9px 16px;background:#1c1c1e;color:#fff;font-size:14px;font-weight:600;cursor:pointer}.s:disabled{opacity:.5;cursor:default}' +
    '@media (max-width:480px){.p{right:8px;left:8px;bottom:84px;width:auto;max-width:none;height:calc(100vh - 110px)}}' +
    '</style>' +
    '<div class="p" role="dialog" aria-modal="false"><div class="h"><div><b></b><small></small></div><button class="x" type="button">&times;</button></div>' +
    '<div class="l" aria-live="polite"></div><form><input class="nm" maxlength="100" autocomplete="name"><input class="ph" maxlength="30" type="tel" autocomplete="tel">' +
    '<textarea class="tx" maxlength="2000" required></textarea><div class="r"><span></span><button class="s" type="submit"></button></div></form></div>' +
    '<button class="b" type="button"><svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/></svg></button>';
  var q = function (s) { return root.querySelector(s); };
  var panel = q('.p'), list = q('.l'), form = q('form'), name = q('.nm'), phone = q('.ph'), text = q('.tx'), err = q('.r span'), sendBtn = q('.s'), btn = q('.b');
  q('.h b').textContent = T.title; q('.h small').textContent = T.lead; q('.x').setAttribute('aria-label', T.close);
  panel.setAttribute('aria-label', T.title); btn.setAttribute('aria-label', T.open);
  name.placeholder = T.name; phone.placeholder = T.phone; text.placeholder = T.text; sendBtn.textContent = T.send;
  var messages = [], open = false, timer = null, busy = false;
  function render() {
    list.textContent = '';
    var hi = document.createElement('div'); hi.className = 'm hi'; hi.textContent = T.hello; list.appendChild(hi);
    messages.forEach(function (m) {
      var el = document.createElement('div'); el.className = 'm ' + (m.direction === 'in' ? 'in' : 'out');
      el.textContent = m.body; el.title = (m.direction === 'in' ? T.you : T.team) + ' · ' + new Date(m.sentAt).toLocaleString();
      list.appendChild(el);
    });
    list.scrollTop = list.scrollHeight;
    var known = !!state.introduced;
    name.style.display = known ? 'none' : ''; phone.style.display = known ? 'none' : '';
    var replies = messages.filter(function (m) { return m.direction === 'out'; }).length;
    if (open) { state.seen = replies; store(false, state); }
    var unread = Math.max(0, replies - (state.seen || 0));
    var badge = btn.querySelector('.n');
    if (unread && !open) { if (!badge) { badge = document.createElement('span'); badge.className = 'n'; btn.appendChild(badge); } badge.textContent = String(unread); }
    else if (badge) badge.remove();
  }
  function load() {
    if (!state.started) return;
    fetch(C.endpoint + '/messages?visitor=' + encodeURIComponent(state.visitor), { credentials: 'omit' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) { if (data && Array.isArray(data.messages)) { messages = data.messages; render(); } })
      .catch(function () {});
  }
  function schedule() { clearInterval(timer); timer = setInterval(load, open ? 4000 : 30000); }
  function toggle(value) { open = value; panel.classList.toggle('o', open); schedule(); render(); if (open) { load(); setTimeout(function () { text.focus(); }, 50); } }
  btn.addEventListener('click', function () { toggle(!open); });
  q('.x').addEventListener('click', function () { toggle(false); });
  text.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); } });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var body = text.value.trim();
    if (!body || busy) return;
    busy = true; sendBtn.disabled = true; err.textContent = '';
    var payload = { visitor: state.visitor, text: body, page: String(location.href).slice(0, 500) };
    if (!state.introduced) { if (name.value.trim()) payload.name = name.value.trim(); if (phone.value.trim()) payload.phone = phone.value.trim(); }
    fetch(C.endpoint + '/messages', { method: 'POST', credentials: 'omit', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
      .then(function (data) {
        state.started = true; state.introduced = true; store(false, state);
        text.value = '';
        if (data && Array.isArray(data.messages)) messages = data.messages;
        render();
      })
      .catch(function () { err.textContent = T.failed; })
      .then(function () { busy = false; sendBtn.disabled = false; });
  });
  function mount() { document.body.appendChild(host); render(); schedule(); load(); }
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
})();
`
}

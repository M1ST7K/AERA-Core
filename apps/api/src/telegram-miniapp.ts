/**
 * The Telegram Mini App: one self-contained page served by the API. It renders texts and
 * formatted numbers exactly as the server sends them (see telegram-text.ts), so the app and the
 * chat never disagree. Visual language follows the AERA brand: ink, cream, one orange accent.
 *
 * The script is plain ES5-style string concatenation on purpose: this file is a template
 * literal, so the embedded code must not use template literals of its own.
 */
import { readFileSync } from 'node:fs'

let sdk: string | null = null

/**
 * The Telegram Mini App SDK, vendored and served from our own origin: telegram.org is often
 * unreachable from Russian networks, and a failed SDK load leaves the app without initData.
 */
export function telegramWebAppSdk(): string {
  sdk ??= readFileSync(new URL('./vendor/telegram-web-app.js', import.meta.url), 'utf8')
  return sdk
}

export function telegramMiniAppHtml(): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="color-scheme" content="light dark" />
  <title>AERA</title>
  <script src="sdk.js?64"></script>
  <style>
    :root{--bg:#f2eee6;--surface:#fffaf1;--surface2:#e8e2d8;--ink:#0b0c10;--muted:#6b6860;--line:rgba(11,12,16,.1);--accent:#ff805c;--pos:#2c6639;--neg:#a3261a;--warn:#7a4a00;--ok:#2c6639;--nav:rgba(255,250,241,.92)}
    [data-theme=dark]{--bg:#0b0c10;--surface:#14151b;--surface2:#1c1d24;--ink:#f2eee6;--muted:#9a978f;--line:rgba(255,250,241,.1);--pos:#8acb9b;--neg:#ff7a6b;--warn:#ffc266;--ok:#8acb9b;--nav:rgba(20,21,27,.92)}
    *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
    html,body{margin:0;background:var(--bg);color:var(--ink)}
    body{font:15px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;padding:calc(12px + var(--tg-content-safe-area-inset-top,0px) + env(safe-area-inset-top)) 16px calc(96px + env(safe-area-inset-bottom))}
    button,input,textarea,select{font:inherit;color:inherit}
    .shell{max-width:640px;margin:0 auto}
    .num{font-variant-numeric:tabular-nums;letter-spacing:-.02em}
    .top{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:4px 0 18px}
    .brand{display:flex;align-items:center;gap:10px;min-width:0}
    .mark{width:30px;height:30px;flex:none;border-radius:9px;background:#f2eee6;display:grid;place-items:center;box-shadow:inset 0 0 0 1px var(--line)}
    .mark svg{width:22px;height:22px}
    .brand b{font-size:13px;font-weight:600;letter-spacing:.18em}
    .brand span{display:block;font-size:13px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:52vw}
    .ws{appearance:none;border:1px solid var(--line);background:transparent;border-radius:999px;padding:6px 12px;font-size:13px;color:var(--muted);max-width:46vw;text-overflow:ellipsis}
    .seg{display:inline-flex;padding:3px;border-radius:999px;background:var(--surface2);gap:2px;margin:2px 0 16px}
    .seg button{border:0;background:transparent;border-radius:999px;padding:6px 14px;font-size:13px;color:var(--muted);font-weight:500}
    .seg button.on{background:var(--surface);color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.08)}
    h1{font-size:24px;line-height:1.15;font-weight:600;letter-spacing:-.02em;margin:0 0 6px}
    h2{font-size:13px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:26px 0 10px}
    .muted{color:var(--muted)}.small{font-size:13px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:1px;background:var(--line);border:1px solid var(--line);border-radius:16px;overflow:hidden}
    .kpi{background:var(--surface);padding:14px 14px 13px}
    .kpi .l{font-size:12px;color:var(--muted);min-height:32px}
    .kpi .v{font-size:24px;font-weight:600;margin-top:6px;line-height:1.1}
    .kpi .c{font-size:12px;margin-top:6px;color:var(--muted)}
    .pos{color:var(--pos)!important}.neg{color:var(--neg)!important}
    .list{background:var(--surface);border:1px solid var(--line);border-radius:16px;overflow:hidden}
    .item{display:flex;gap:12px;padding:14px;border-top:1px solid var(--line);align-items:flex-start}
    .item:first-child{border-top:0}
    .dot{width:8px;height:8px;border-radius:50%;margin-top:7px;flex:none;background:var(--muted)}
    .dot.critical{background:var(--neg)}.dot.warning{background:var(--accent)}.dot.ok{background:var(--ok)}
    .grow{flex:1;min-width:0}
    .item b{display:block;font-weight:500}
    .item .s{font-size:13px;color:var(--muted);margin-top:2px}
    .tag{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin-bottom:3px}
    .note{padding:14px;font-size:14px;color:var(--muted)}
    .state{display:flex;gap:12px;align-items:flex-start;padding:14px;background:var(--surface);border:1px solid var(--line);border-radius:16px;font-size:14px}
    .btn{border:1px solid var(--line);background:transparent;border-radius:999px;padding:7px 13px;font-size:13px;font-weight:500;white-space:nowrap}
    .btn:disabled{opacity:.5}
    .primary{width:100%;border:0;border-radius:12px;padding:13px;background:var(--ink);color:var(--bg);font-weight:600}
    .primary:disabled{opacity:.6}
    .quiet{width:100%;margin-top:12px;border:1px solid var(--line);background:transparent;border-radius:12px;padding:12px;color:var(--neg);font-weight:500}
    .form{display:grid;gap:12px;padding:14px}
    .field{display:block}.field span{display:block;font-size:12px;color:var(--muted);margin-bottom:6px}
    .input{width:100%;border:1px solid var(--line);background:var(--bg);border-radius:10px;padding:11px 12px;outline:none}
    .input:focus{border-color:var(--ink)}
    textarea.input{min-height:110px;resize:vertical}
    .toggle{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px;border-top:1px solid var(--line)}
    .toggle:first-child{border-top:0}
    .switch{width:46px;height:28px;border-radius:999px;border:0;background:var(--surface2);position:relative;flex:none;transition:background .2s}
    .switch:after{content:"";position:absolute;width:22px;height:22px;border-radius:50%;background:#fff;top:3px;left:3px;box-shadow:0 1px 3px rgba(0,0,0,.25);transition:transform .2s}
    .switch.on{background:var(--ink)}.switch.on:after{transform:translateX(18px)}
    [data-theme=dark] .switch.on:after{background:var(--bg)}
    .nav{position:fixed;left:0;right:0;bottom:0;background:var(--nav);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-top:1px solid var(--line);padding:6px 6px calc(6px + env(safe-area-inset-bottom));display:flex;justify-content:center}
    .nav div{display:flex;width:100%;max-width:640px}
    .nav button{flex:1;border:0;background:transparent;color:var(--muted);font-size:11px;font-weight:500;padding:6px 2px;display:grid;justify-items:center;gap:3px}
    .nav button svg{width:22px;height:22px;stroke:currentColor;fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
    .nav button.on{color:var(--ink)}
    .section{display:none}.section.on{display:block}
    .sk{background:var(--surface2);border-radius:10px;animation:p 1.2s ease-in-out infinite}
    @keyframes p{50%{opacity:.5}}
    @media (prefers-reduced-motion:reduce){.sk{animation:none}}
    .center{min-height:70vh;display:grid;place-items:center;text-align:center}
    .error{color:var(--neg);font-size:13px}
  </style>
</head>
<body><main class="shell" id="app"></main><nav class="nav" id="nav" hidden><div id="navInner"></div></nav>
<script>
(function(){
 var MARK='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.6 20.4 L12 3.8 L15.98 12.99" fill="none" stroke="#0b0c10" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19.3" cy="19.9" r="2.9" fill="#ff805c"/></svg>';
 var ICON={overview:'<path d="M4 19V10M10 19V5M16 19v-6M22 19H2"/>',insights:'<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',sources:'<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',support:'<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z"/>',settings:'<circle cx="12" cy="12" r="3"/><path d="M19 12h2M3 12h2M12 3v2M12 19v2M17 7l1.4-1.4M5.6 18.4 7 17M17 17l1.4 1.4M5.6 5.6 7 7"/>',admin:'<path d="M12 3l8 4v5c0 4.4-3.4 8.3-8 9-4.6-.7-8-4.6-8-9V7z"/>'};
 var SITE='https://aera-platform.ru';
 var LOGIN_ERROR={INVALID_CREDENTIALS:'Неверная почта или пароль.',EMAIL_NOT_VERIFIED:'Почта ещё не подтверждена. Введите код из письма на сайте AERA.',WORKSPACE_NOT_FOUND:'Аккаунт есть, но настройка не закончена. Завершите её на сайте AERA.',ACCOUNT_DISABLED:'Аккаунт отключён. Напишите нам в этот чат.',RATE_LIMITED:'Слишком много попыток. Подождите минуту.'};
 var LABEL={overview:'Обзор',insights:'Изменения',sources:'Подключения',support:'Поддержка',settings:'Уведомления',admin:'Админ'};
 function launchParams(){var out={};try{var h=location.hash.slice(1);if(!h){var s=sessionStorage.getItem('__telegram__initParams');if(s){return JSON.parse(s)}}h.split('&').forEach(function(p){var i=p.indexOf('=');if(i>0){out[decodeURIComponent(p.slice(0,i))]=decodeURIComponent(p.slice(i+1))}})}catch(e){}return out} function fallbackWebApp(){var p=launchParams();if(!p.tgWebAppData)return null;var theme={};try{theme=JSON.parse(p.tgWebAppThemeParams||'{}')}catch(e){}var bg=theme.bg_color||'';var dark=false;if(/^#[0-9a-f]{6}$/i.test(bg)){var n=parseInt(bg.slice(1),16);dark=((n>>16)*299+((n>>8)&255)*587+(n&255)*114)/1000<128}var noop=function(){};return {initData:p.tgWebAppData,colorScheme:dark?'dark':'light',platform:p.tgWebAppPlatform||'unknown',ready:noop,expand:noop,onEvent:noop,setHeaderColor:noop,setBackgroundColor:noop,setBottomBarColor:noop,openLink:function(u){location.href=u},openTelegramLink:function(u){location.href=u},close:noop,showAlert:function(m,cb){alert(m);if(cb)cb()},showConfirm:function(m,cb){cb(confirm(m))}}} var tg=(window.Telegram&&window.Telegram.WebApp&&window.Telegram.WebApp.initData)?window.Telegram.WebApp:(fallbackWebApp()||(window.Telegram&&window.Telegram.WebApp));var root=document.getElementById('app');
 function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]})}
 function applyTheme(){var dark=tg&&tg.colorScheme==='dark';document.documentElement.setAttribute('data-theme',dark?'dark':'light');var bg=dark?'#0b0c10':'#f2eee6';try{tg.setHeaderColor(bg);tg.setBackgroundColor(bg);tg.setBottomBarColor(dark?'#14151b':'#fffaf1')}catch(e){}}
 if(!tg||!tg.initData){applyTheme();root.innerHTML='<div class="center"><div><div class="mark" style="margin:0 auto 16px">'+MARK+'</div><h1>Откройте AERA в Telegram</h1><p class="muted">Приложение открывается только из чата с ботом @aera_platform_bot: так мы понимаем, что это вы.</p></div></div>';return}
 tg.ready();tg.expand();applyTheme();try{tg.onEvent('themeChanged',applyTheme)}catch(e){}
 var headers={'x-telegram-init-data':tg.initData,'content-type':'application/json'};var state=null;
 var params=new URLSearchParams(location.search);var tab=params.get('tab')||'overview';if(tab==='app')tab='overview';var days=7;
 function api(path,opts){opts=opts||{};return fetch(path,{method:opts.method||'GET',body:opts.body,headers:headers}).then(function(r){if(r.status===204)return null;return r.json().catch(function(){return {}}).then(function(b){if(!r.ok)throw new Error(b&&b.error||'REQUEST_FAILED');return b})})}
 function haptic(){try{tg.HapticFeedback.selectionChanged()}catch(e){}}
 function skeleton(){root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><b>AERA</b></div></div><div class="sk" style="height:30px;width:190px;border-radius:999px;margin-bottom:16px"></div><div class="sk" style="height:196px;border-radius:16px"></div><div class="sk" style="height:14px;width:120px;margin:28px 0 12px"></div><div class="sk" style="height:150px;border-radius:16px"></div>'}
 function login(){document.getElementById('nav').hidden=true;root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><b>AERA</b></div></div><h1>Войдите в AERA</h1><p class="muted">Один раз — и сводки начнут приходить в этот чат. Пароль нужен только для входа и в Telegram не сохраняется.</p><div class="list" style="margin-top:18px"><form id="link" class="form"><label class="field"><span>Электронная почта</span><input class="input" name="email" type="email" autocomplete="username" required></label><label class="field"><span>Пароль</span><input class="input" name="password" type="password" autocomplete="current-password" required></label><button class="primary">Войти</button><div id="loginerr" role="alert"></div></form></div><p class="muted small" style="text-align:center;margin-top:18px">Нет аккаунта? <a href="'+SITE+'/register" id="signup" style="color:var(--ink)">Создайте его на сайте</a></p>';
  document.getElementById('signup').onclick=function(e){e.preventDefault();try{tg.openLink(SITE+'/register')}catch(x){location.href=SITE+'/register'}};
  document.getElementById('link').onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var f=new FormData(form);var b=form.querySelector('button');b.disabled=true;b.textContent='Входим…';api('/v1/telegram/api/link',{method:'POST',body:JSON.stringify({email:f.get('email'),password:f.get('password')})}).then(function(){form.reset();try{tg.HapticFeedback.notificationOccurred('success')}catch(x){}return load()}).catch(function(err){document.getElementById('loginerr').innerHTML='<div class="error">'+esc(LOGIN_ERROR[err.message]||'Не получилось войти. Попробуйте ещё раз через минуту.')+'</div>';b.disabled=false;b.textContent='Войти'})}}
 function kpis(d){if(!d.kpis.length)return '<div class="list"><div class="note">Цифры появятся, когда AERA загрузит первые данные из CRM.</div></div>';return '<div class="grid">'+d.kpis.map(function(m){var c=m.changeText?'<div class="c '+(m.tone==='positive'?'pos':m.tone==='negative'?'neg':'')+'">'+esc(m.changeText)+'</div>':'<div class="c">'+esc(m.note||'нет сравнения')+'</div>';return '<div class="kpi"><div class="l">'+esc(m.label)+'</div><div class="v num">'+esc(m.formatted)+'</div>'+c+'</div>'}).join('')+'</div>'}
 function insightList(items,empty){if(!items.length)return '<div class="list"><div class="note">'+esc(empty)+'</div></div>';return '<div class="list">'+items.map(function(i){return '<div class="item"><span class="dot '+esc(i.severity)+'"></span><div class="grow"><div class="tag">'+esc(i.severityLabel)+'</div><b>'+esc(i.text)+'</b>'+(i.detail?'<div class="s num">'+esc(i.detail)+'</div>':'')+'</div></div>'}).join('')+'</div>'}
 function dataCard(d){var s=d.dataState;return '<div class="list"><div class="item"><span class="dot '+(s.ok?'ok':'warning')+'"></span><div class="grow"><b>'+esc(s.title)+'</b>'+(s.ok?'':'<div class="s">Затронутые показатели могут быть неполными.</div>')+'</div></div>'+s.items.map(function(x){return '<div class="item"><span class="dot" style="opacity:0"></span><div class="grow s" style="margin:0">'+esc(x)+'</div></div>'}).join('')+'</div>'}
 function seg(){return '<div class="seg">'+state.dashboard.windows.map(function(w){return '<button data-days="'+w+'" class="'+(w===state.dashboard.period.requested?'on':'')+'">'+w+' дней</button>'}).join('')+'</div>'}
 function tabs(){var t=['overview','insights','sources','support','settings'];if(state.admin)t.push('admin');return t}
 function shell(){var d=state.dashboard;var ws=state.workspaces.length>1?'<select class="ws" id="ws">'+state.workspaces.map(function(w){return '<option value="'+esc(w.id)+'"'+(w.id===d.workspace.id?' selected':'')+'>'+esc(w.name)+'</option>'}).join('')+'</select>':'';
  var business=d.insights.filter(function(i){return i.kind==='business'});var data=d.insights.filter(function(i){return i.kind==='data'});
  root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><div><b>AERA</b><span>'+esc(d.workspace.name)+'</span></div></div>'+ws+'</div>'+
  '<section id="overview" class="section">'+seg()+kpis(d)+'<h2>Что изменилось</h2>'+insightList(business.slice(0,3),'Значимых изменений нет.')+'<h2>Данные</h2>'+dataCard(d)+'</section>'+
  '<section id="insights" class="section">'+seg()+'<h1>Изменения '+esc(d.period.label)+'</h1><p class="muted small">Здесь то, что заметно изменилось по данным. Это подсказка, где искать, а не доказанная причина.</p><h2>Продажи</h2>'+insightList(business,'Значимых изменений нет.')+'<h2>Данные</h2>'+insightList(data,'Проблем с данными не найдено.')+'</section>'+
  '<section id="sources" class="section"><h1>Подключения</h1><p class="muted small">Откуда AERA берёт данные и всё ли работает.</p><div class="list" style="margin-top:16px">'+(d.connections.map(function(c){var bad=['degraded','action_required','rate_limited'].indexOf(c.status)>=0;var canSync=d.workspace.role!=='viewer'&&c.capabilities&&(c.capabilities.polling||c.capabilities.incrementalSync);return '<div class="item"><span class="dot '+(bad?'warning':'ok')+'"></span><div class="grow"><b>'+esc(c.displayName)+'</b><div class="s num">'+esc(c.statusLabel)+' · '+new Intl.NumberFormat('ru-RU').format(c.recordCount)+' записей</div></div>'+(canSync?'<button class="btn sync" data-id="'+esc(c.id)+'">Обновить</button>':'')+'</div>'}).join('')||'<div class="note">CRM пока не подключена. Подключить её можно в AERA на сайте.</div>')+'</div></section>'+
  '<section id="support" class="section"><h1>Поддержка</h1><p class="muted small">Ответим здесь же, в Telegram.</p><div class="list" style="margin-top:16px"><form id="supportForm" class="form"><label class="field"><span>Тема</span><input class="input" name="subject" maxlength="120" placeholder="Например: не обновляются данные из CRM"></label><label class="field"><span>Сообщение</span><textarea class="input" name="message" maxlength="4000" required placeholder="Что случилось и где вы это видите"></textarea></label><button class="primary">Отправить</button><div id="supporterr" role="alert"></div></form></div><h2>Обращения</h2>'+(state.tickets.length?'<div class="list">'+state.tickets.map(function(t){return '<div class="item"><span class="dot '+(t.status==='resolved'?'ok':'warning')+'"></span><div class="grow"><b>'+esc(t.subject)+'</b><div class="s">'+esc(t.message)+'</div>'+(t.adminReply?'<div class="s" style="color:var(--ink);margin-top:8px">AERA: '+esc(t.adminReply)+'</div>':'')+'<div class="tag" style="margin-top:8px">'+(t.status==='resolved'?'Есть ответ':'В работе')+'</div></div></div>'}).join('')+'</div>':'<div class="list"><div class="note">Обращений пока нет.</div></div>')+'</section>'+
  '<section id="settings" class="section"><h1>Уведомления</h1><p class="muted small">Что AERA присылает в этот чат.</p><div class="list" style="margin-top:16px">'+toggle('digestEnabled','Ежедневная сводка','Каждый день в 9:00 по времени компании')+toggle('criticalAlertsEnabled','Срочные сообщения','Резкие изменения в продажах и сбои подключений')+toggle('notificationsEnabled','Все сообщения AERA','Выключите, чтобы бот молчал')+'</div><button id="unlink" class="quiet">Отключить Telegram от AERA</button></section>'+
  '<section id="admin" class="section"></section>';
  renderNav();setActive();bind()}
 function toggle(k,t,s){return '<div class="toggle"><div><b style="font-weight:500">'+t+'</b><div class="small muted">'+s+'</div></div><button class="switch '+(state.preferences[k]?'on':'')+'" data-pref="'+k+'" role="switch" aria-checked="'+(state.preferences[k]?'true':'false')+'" aria-label="'+t+'"></button></div>'}
 function renderNav(){var n=document.getElementById('nav');n.hidden=false;document.getElementById('navInner').innerHTML=tabs().map(function(x){return '<button data-tab="'+x+'" class="'+(x===tab?'on':'')+'"><svg viewBox="0 0 24 24">'+ICON[x]+'</svg>'+LABEL[x]+'</button>'}).join('');document.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){tab=b.getAttribute('data-tab');haptic();setActive();window.scrollTo(0,0)}})}
 function setActive(){if(tabs().indexOf(tab)<0)tab='overview';document.querySelectorAll('.section').forEach(function(x){x.classList.toggle('on',x.id===tab)});document.querySelectorAll('[data-tab]').forEach(function(x){x.classList.toggle('on',x.getAttribute('data-tab')===tab)});if(tab==='admin'&&state.admin)loadAdmin()}
 function loadAdmin(){var el=document.getElementById('admin');el.innerHTML='<div class="sk" style="height:180px;border-radius:16px"></div>';api('/v1/telegram/api/admin').then(function(a){var names={workspaces:'Компании',linkedTelegramUsers:'Клиенты в Telegram',openTickets:'Открытые обращения',degradedConnections:'Подключения с ошибками'};
  el.innerHTML='<h1>Администрирование</h1><div class="grid" style="margin-top:16px">'+Object.keys(a.stats).map(function(k){return '<div class="kpi"><div class="l">'+esc(names[k]||k)+'</div><div class="v num">'+esc(a.stats[k])+'</div></div>'}).join('')+'</div><h2>Открытые обращения</h2>'+(a.tickets.length?'<div class="list">'+a.tickets.map(function(t){return '<div class="item"><div class="grow"><b>'+esc(t.subject)+'</b><div class="s">'+esc(t.message)+'</div><form class="reply form" style="padding:12px 0 0" data-id="'+esc(t.id)+'"><textarea class="input" name="message" required placeholder="Ответ клиенту"></textarea><button class="primary">Ответить и закрыть</button></form></div></div>'}).join('')+'</div>':'<div class="list"><div class="note">Открытых обращений нет.</div></div>')+
  '<h2>Рассылка</h2><div class="list"><form id="broadcast" class="form"><textarea class="input" name="message" maxlength="3500" required placeholder="Сообщение всем клиентам с включёнными уведомлениями"></textarea><button class="primary">Отправить</button></form></div><h2>Компании</h2><div class="list">'+a.workspaces.map(function(w){return '<div class="item"><span class="dot '+(w.degraded?'warning':'ok')+'"></span><div class="grow"><b>'+esc(w.name)+'</b><div class="s num">Подключений: '+w.connections+' · ошибок в данных: '+w.qualityIssues+'</div></div></div>'}).join('')+'</div>';bindAdmin()}).catch(function(){el.innerHTML='<div class="error">Не удалось загрузить раздел.</div>'})}
 function bind(){
  document.querySelectorAll('[data-days]').forEach(function(b){b.onclick=function(){days=Number(b.getAttribute('data-days'));haptic();load(true)}});
  var ws=document.getElementById('ws');if(ws)ws.onchange=function(e){api('/v1/telegram/api/workspace',{method:'POST',body:JSON.stringify({workspaceId:e.target.value})}).then(function(){haptic();return load(true)})};
  document.querySelectorAll('.sync').forEach(function(b){b.onclick=function(){b.disabled=true;b.textContent='Обновляем…';api('/v1/telegram/api/sync/'+encodeURIComponent(b.getAttribute('data-id')),{method:'POST',body:'{}'}).then(function(){haptic();b.textContent='Запущено'}).catch(function(){b.disabled=false;b.textContent='Обновить'})}});
  document.querySelectorAll('[data-pref]').forEach(function(b){b.onclick=function(){var k=b.getAttribute('data-pref');var v=!state.preferences[k];api('/v1/telegram/api/preferences',{method:'PATCH',body:JSON.stringify((function(){var o={};o[k]=v;return o})())}).then(function(){state.preferences[k]=v;b.classList.toggle('on',v);b.setAttribute('aria-checked',String(v));haptic()})}});
  document.getElementById('supportForm').onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var f=new FormData(form),btn=form.querySelector('button');btn.disabled=true;btn.textContent='Отправляем…';api('/v1/telegram/api/support',{method:'POST',body:JSON.stringify({subject:f.get('subject'),message:f.get('message')})}).then(function(){try{tg.HapticFeedback.notificationOccurred('success')}catch(x){}tab='support';return load(true)}).catch(function(){btn.disabled=false;btn.textContent='Отправить';document.getElementById('supporterr').innerHTML='<div class="error">Не отправилось. Проверьте интернет и попробуйте ещё раз.</div>'})};
  document.getElementById('unlink').onclick=function(){tg.showConfirm('Отключить Telegram от AERA? Сводки перестанут приходить.',function(ok){if(ok)api('/v1/telegram/api/link',{method:'DELETE'}).then(function(){haptic();return load()})})}}
 function bindAdmin(){document.querySelectorAll('.reply').forEach(function(f){f.onsubmit=function(e){e.preventDefault();var d=new FormData(e.currentTarget);api('/v1/telegram/api/admin/tickets/'+encodeURIComponent(e.currentTarget.getAttribute('data-id'))+'/reply',{method:'POST',body:JSON.stringify({message:d.get('message')})}).then(function(){haptic();loadAdmin()})}});var b=document.getElementById('broadcast');if(b)b.onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var d=new FormData(form);tg.showConfirm('Отправить сообщение всем клиентам с включёнными уведомлениями?',function(ok){if(!ok)return;api('/v1/telegram/api/admin/broadcast',{method:'POST',body:JSON.stringify({message:d.get('message')})}).then(function(r){tg.showAlert('Отправлено: '+r.sent+' из '+r.total);form.reset()})})}}
 function load(quiet){if(!quiet)skeleton();return api('/v1/telegram/api/state?days='+days).then(function(s){state=s;if(!state.linked)login();else shell()}).catch(function(){document.getElementById('nav').hidden=true;root.innerHTML='<div class="center"><div><h1>Не удалось открыть AERA</h1><p class="muted">Закройте и откройте снова. Если не поможет, подождите пару минут — возможно, мы обновляем сервис.</p></div></div>'})}
 load();
})();
</script></body></html>`
}

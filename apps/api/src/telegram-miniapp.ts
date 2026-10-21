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

/** Cabinet page for each Mini App tab; the admin tab exists only in the built-in page. */
const CABINET_PATHS: Record<string, string> = {
  overview: '/account',
  app: '/account',
  insights: '/analytics',
  sources: '/connect',
  settings: '/account/notifications',
  support: '/account/help',
}

/**
 * With `cabinetUrl` the page hands over to the website cabinet, carrying Telegram's launch data
 * in the hash so the cabinet can sign a linked user in. Telegram Web embeds Mini Apps in a frame
 * the website does not allow, so there the built-in page stays.
 */
export function telegramMiniAppHtml(cabinetUrl?: string): string {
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
 var I18N={ru:{openTg:'Откройте AERA в Telegram',openTgBody:'Приложение открывается только из чата с ботом @aera_platform_bot: так мы понимаем, что это вы.',tab_overview:'Обзор',tab_insights:'Изменения',tab_sources:'Подключения',tab_support:'Поддержка',tab_settings:'Уведомления',tab_admin:'Админ',signIn:'Войдите в AERA',signInBody:'Один раз — и сводки начнут приходить в этот чат. Пароль нужен только для входа и в Telegram не сохраняется.',email:'Электронная почта',password:'Пароль',signInBtn:'Войти',signingIn:'Входим…',signInFailed:'Не получилось войти. Попробуйте ещё раз через минуту.',noAccount:'Нет аккаунта?',createOnSite:'Создайте его на сайте',kpisEmpty:'Цифры появятся, когда AERA загрузит первые данные из CRM.',noComparison:'нет сравнения',affected:'Затронутые показатели могут быть неполными.',days:' дней',whatChanged:'Что изменилось',noChanges:'Значимых изменений нет.',data:'Данные',changesTitle:'Изменения ',insightsIntro:'Здесь то, что заметно изменилось по данным. Это подсказка, где искать, а не доказанная причина.',sales:'Продажи',noDataProblems:'Проблем с данными не найдено.',sourcesIntro:'Откуда AERA берёт данные и всё ли работает.',records:' записей',refresh:'Обновить',noCrm:'CRM пока не подключена. Подключить её можно в AERA на сайте.',refreshing:'Обновляем…',started:'Запущено',supportIntro:'Ответим здесь же, в Telegram.',subject:'Тема',subjectPh:'Например: не обновляются данные из CRM',message:'Сообщение',messagePh:'Что случилось и где вы это видите',send:'Отправить',tickets:'Обращения',answered:'Есть ответ',inProgress:'В работе',noTickets:'Обращений пока нет.',sending:'Отправляем…',sendFailed:'Не отправилось. Проверьте интернет и попробуйте ещё раз.',settingsIntro:'Что AERA присылает в этот чат.',digest:'Ежедневная сводка',digestSub:'Каждый день в 9:00 по времени компании',alerts:'Срочные сообщения',alertsSub:'Резкие изменения в продажах и сбои подключений',all:'Все сообщения AERA',allSub:'Выключите, чтобы бот молчал',language:'Язык',languageSub:'Бот и приложение',unlink:'Отключить Telegram от AERA',unlinkConfirm:'Отключить Telegram от AERA? Сводки перестанут приходить.',adminTitle:'Администрирование',stat_workspaces:'Компании',stat_linkedTelegramUsers:'Клиенты в Telegram',stat_openTickets:'Открытые обращения',stat_degradedConnections:'Подключения с ошибками',replyPh:'Ответ клиенту',replyClose:'Ответить и закрыть',noOpenTickets:'Открытых обращений нет.',broadcast:'Рассылка',broadcastPh:'Сообщение всем клиентам с включёнными уведомлениями',connectionsN:'Подключений: ',dataErrors:' · ошибок в данных: ',adminFailed:'Не удалось загрузить раздел.',broadcastConfirm:'Отправить сообщение всем клиентам с включёнными уведомлениями?',sentOf:'Отправлено: ',of:' из ',frozenTitle:'Пробный период закончился',frozenBody:'Данные и синхронизация с CRM приостановлены. Выберите тариф — и всё продолжит работать с того же места.',frozenCta:'Выбрать тариф',loadFailed:'Не удалось открыть AERA',loadFailedBody:'Закройте и откройте снова. Если не поможет, подождите пару минут — возможно, мы обновляем сервис.',locale:'ru-RU',LOGIN_ERROR:{INVALID_CREDENTIALS:'Неверная почта или пароль.',EMAIL_NOT_VERIFIED:'Почта ещё не подтверждена. Введите код из письма на сайте AERA.',WORKSPACE_NOT_FOUND:'Аккаунт есть, но настройка не закончена. Завершите её на сайте AERA.',ACCOUNT_DISABLED:'Аккаунт отключён. Напишите нам в этот чат.',RATE_LIMITED:'Слишком много попыток. Подождите минуту.',TWO_FACTOR_REQUIRED:'Включена двухфакторная защита: введите код из приложения-аутентификатора или резервный код.',INVALID_TWO_FACTOR_CODE:'Код не подошёл. Проверьте время на телефоне и попробуйте снова.'},code:'Код из приложения'},
  en:{openTg:'Open AERA in Telegram',openTgBody:'The app opens only from the chat with @aera_platform_bot: this is how we know it is you.',tab_overview:'Overview',tab_insights:'Changes',tab_sources:'Connections',tab_support:'Support',tab_settings:'Notifications',tab_admin:'Admin',signIn:'Sign in to AERA',signInBody:'Just once, and summaries will start coming to this chat. The password is only used to sign in and is not stored in Telegram.',email:'Email',password:'Password',signInBtn:'Sign in',signingIn:'Signing in…',signInFailed:'Could not sign in. Try again in a minute.',noAccount:'No account?',createOnSite:'Create one on the website',kpisEmpty:'Numbers will appear once AERA loads the first data from your CRM.',noComparison:'no comparison',affected:'Affected numbers may be incomplete.',days:' days',whatChanged:'What changed',noChanges:'No significant changes.',data:'Data',changesTitle:'Changes ',insightsIntro:'Here is what noticeably changed in the data. It is a hint where to look, not a proven cause.',sales:'Sales',noDataProblems:'No data problems found.',sourcesIntro:'Where AERA gets its data and whether everything works.',records:' records',refresh:'Refresh',noCrm:'Your CRM is not connected yet. You can connect it in AERA on the website.',refreshing:'Refreshing…',started:'Started',supportIntro:'We will reply right here, in Telegram.',subject:'Subject',subjectPh:'For example: CRM data is not updating',message:'Message',messagePh:'What happened and where you see it',send:'Send',tickets:'Requests',answered:'Answered',inProgress:'In progress',noTickets:'No requests yet.',sending:'Sending…',sendFailed:'Not sent. Check your internet connection and try again.',settingsIntro:'What AERA sends to this chat.',digest:'Daily summary',digestSub:'Every day at 9:00 company time',alerts:'Urgent messages',alertsSub:'Sharp changes in sales and connection failures',all:'All AERA messages',allSub:'Turn off to keep the bot silent',language:'Language',languageSub:'Bot and app',unlink:'Disconnect Telegram from AERA',unlinkConfirm:'Disconnect Telegram from AERA? Summaries will stop coming.',adminTitle:'Administration',stat_workspaces:'Companies',stat_linkedTelegramUsers:'Customers in Telegram',stat_openTickets:'Open requests',stat_degradedConnections:'Connections with errors',replyPh:'Reply to the customer',replyClose:'Reply and close',noOpenTickets:'No open requests.',broadcast:'Broadcast',broadcastPh:'Message to all customers with notifications on',connectionsN:'Connections: ',dataErrors:' · data errors: ',adminFailed:'Could not load this section.',broadcastConfirm:'Send the message to all customers with notifications on?',sentOf:'Sent: ',of:' of ',frozenTitle:'Your trial has ended',frozenBody:'Data and CRM sync are paused. Choose a plan and everything continues where it stopped.',frozenCta:'Choose a plan',loadFailed:'Could not open AERA',loadFailedBody:'Close and open it again. If that does not help, wait a couple of minutes — we may be updating the service.',locale:'en-US',LOGIN_ERROR:{INVALID_CREDENTIALS:'Wrong email or password.',EMAIL_NOT_VERIFIED:'Your email is not confirmed yet. Enter the code from the email on the AERA website.',WORKSPACE_NOT_FOUND:'The account exists, but setup is not finished. Finish it on the AERA website.',ACCOUNT_DISABLED:'The account is disabled. Write to us in this chat.',RATE_LIMITED:'Too many attempts. Wait a minute.',TWO_FACTOR_REQUIRED:'Two-factor sign-in is on: enter the code from your authenticator app or a recovery code.',INVALID_TWO_FACTOR_CODE:'The code did not work. Check the time on your phone and try again.'},code:'Authenticator code'}};
 var lang='ru';var L=I18N.ru;
 function t(k){return L[k]!=null?L[k]:I18N.ru[k]}
 function langOf(code){var c=String(code||'').toLowerCase().split(/[-_]/)[0];return ['ru','uk','be','kk'].indexOf(c)>=0?'ru':'en'}
 function setLang(l){lang=l==='en'?'en':'ru';L=I18N[lang];document.documentElement.lang=lang}
 function launchParams(){var out={};try{var h=location.hash.slice(1);if(!h){var s=sessionStorage.getItem('__telegram__initParams');if(s){return JSON.parse(s)}}h.split('&').forEach(function(p){var i=p.indexOf('=');if(i>0){out[decodeURIComponent(p.slice(0,i))]=decodeURIComponent(p.slice(i+1))}})}catch(e){}return out} function fallbackWebApp(){var p=launchParams();if(!p.tgWebAppData)return null;var theme={};try{theme=JSON.parse(p.tgWebAppThemeParams||'{}')}catch(e){}var bg=theme.bg_color||'';var dark=false;if(/^#[0-9a-f]{6}$/i.test(bg)){var n=parseInt(bg.slice(1),16);dark=((n>>16)*299+((n>>8)&255)*587+(n&255)*114)/1000<128}var noop=function(){};return {initData:p.tgWebAppData,colorScheme:dark?'dark':'light',platform:p.tgWebAppPlatform||'unknown',ready:noop,expand:noop,onEvent:noop,setHeaderColor:noop,setBackgroundColor:noop,setBottomBarColor:noop,openLink:function(u){location.href=u},openTelegramLink:function(u){location.href=u},close:noop,showAlert:function(m,cb){alert(m);if(cb)cb()},showConfirm:function(m,cb){cb(confirm(m))}}} var tg=(window.Telegram&&window.Telegram.WebApp&&window.Telegram.WebApp.initData)?window.Telegram.WebApp:(fallbackWebApp()||(window.Telegram&&window.Telegram.WebApp));var root=document.getElementById('app');
 function initialLang(){try{var u=tg&&tg.initDataUnsafe&&tg.initDataUnsafe.user;if(u&&u.language_code)return langOf(u.language_code);var raw=tg&&tg.initData?new URLSearchParams(tg.initData).get('user'):null;if(raw)return langOf(JSON.parse(raw).language_code)}catch(e){}return langOf(navigator.language)}
 setLang(initialLang());var redirected=false;
 function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[c]})}
 function applyTheme(){var dark=tg&&tg.colorScheme==='dark';document.documentElement.setAttribute('data-theme',dark?'dark':'light');var bg=dark?'#0b0c10':'#f2eee6';try{tg.setHeaderColor(bg);tg.setBackgroundColor(bg);tg.setBottomBarColor(dark?'#14151b':'#fffaf1')}catch(e){}}
 if(!tg||!tg.initData){applyTheme();root.innerHTML='<div class="center"><div><div class="mark" style="margin:0 auto 16px">'+MARK+'</div><h1>'+t('openTg')+'</h1><p class="muted">'+t('openTgBody')+'</p></div></div>';return}
 var CABINET=${JSON.stringify(cabinetUrl ?? '')};var CABINET_PATHS=${JSON.stringify(CABINET_PATHS)};
 (function(){var tabName=new URLSearchParams(location.search).get('tab')||'overview';var path=CABINET_PATHS[tabName];if(!CABINET||!path||/^web/.test(String(tg.platform||'')))return;var hash=location.hash.indexOf('tgWebAppData=')>=0?location.hash:'#tgWebAppData='+encodeURIComponent(tg.initData)+'&tgWebAppVersion='+encodeURIComponent(tg.version||'')+'&tgWebAppPlatform='+encodeURIComponent(tg.platform||'');var prefix=initialLang()==='en'?'/en':'';redirected=true;location.replace(CABINET+prefix+path+hash)})();
 if(redirected)return;
 tg.ready();tg.expand();applyTheme();try{tg.onEvent('themeChanged',applyTheme)}catch(e){}
 var headers={'x-telegram-init-data':tg.initData,'content-type':'application/json'};var state=null;
 var params=new URLSearchParams(location.search);var tab=params.get('tab')||'overview';if(tab==='app')tab='overview';var days=7;
 function api(path,opts){opts=opts||{};return fetch(path,{method:opts.method||'GET',body:opts.body,headers:headers}).then(function(r){if(r.status===204)return null;return r.json().catch(function(){return {}}).then(function(b){if(!r.ok)throw new Error(b&&b.error||'REQUEST_FAILED');return b})})}
 function haptic(){try{tg.HapticFeedback.selectionChanged()}catch(e){}}
 function skeleton(){root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><b>AERA</b></div></div><div class="sk" style="height:30px;width:190px;border-radius:999px;margin-bottom:16px"></div><div class="sk" style="height:196px;border-radius:16px"></div><div class="sk" style="height:14px;width:120px;margin:28px 0 12px"></div><div class="sk" style="height:150px;border-radius:16px"></div>'}
 function login(){document.getElementById('nav').hidden=true;root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><b>AERA</b></div></div><h1>'+t('signIn')+'</h1><p class="muted">'+t('signInBody')+'</p><div class="list" style="margin-top:18px"><form id="link" class="form"><label class="field"><span>'+t('email')+'</span><input class="input" name="email" type="email" autocomplete="username" required></label><label class="field"><span>'+t('password')+'</span><input class="input" name="password" type="password" autocomplete="current-password" required></label><label class="field" id="codefield" hidden><span>'+t('code')+'</span><input class="input" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="32"></label><button class="primary">'+t('signInBtn')+'</button><div id="loginerr" role="alert"></div></form></div><p class="muted small" style="text-align:center;margin-top:18px">'+t('noAccount')+' <a href="'+SITE+'/register" id="signup" style="color:var(--ink)">'+t('createOnSite')+'</a></p>';
  document.getElementById('signup').onclick=function(e){e.preventDefault();try{tg.openLink(SITE+'/register')}catch(x){location.href=SITE+'/register'}};
  document.getElementById('link').onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var f=new FormData(form);var b=form.querySelector('button');b.disabled=true;b.textContent=t('signingIn');api('/v1/telegram/api/link',{method:'POST',body:JSON.stringify({email:f.get('email'),password:f.get('password'),code:f.get('code')||undefined})}).then(function(){form.reset();try{tg.HapticFeedback.notificationOccurred('success')}catch(x){}return load()}).catch(function(err){if(err.message==='TWO_FACTOR_REQUIRED'||err.message==='INVALID_TWO_FACTOR_CODE'){var cf=document.getElementById('codefield');cf.hidden=false;cf.querySelector('input').focus()}document.getElementById('loginerr').innerHTML='<div class="error">'+esc(L.LOGIN_ERROR[err.message]||t('signInFailed'))+'</div>';b.disabled=false;b.textContent=t('signInBtn')})}}
 function kpis(d){if(!d.kpis.length)return '<div class="list"><div class="note">'+t('kpisEmpty')+'</div></div>';return '<div class="grid">'+d.kpis.map(function(m){var c=m.changeText?'<div class="c '+(m.tone==='positive'?'pos':m.tone==='negative'?'neg':'')+'">'+esc(m.changeText)+'</div>':'<div class="c">'+esc(m.note||t('noComparison'))+'</div>';return '<div class="kpi"><div class="l">'+esc(m.label)+'</div><div class="v num">'+esc(m.formatted)+'</div>'+c+'</div>'}).join('')+'</div>'}
 function insightList(items,empty){if(!items.length)return '<div class="list"><div class="note">'+esc(empty)+'</div></div>';return '<div class="list">'+items.map(function(i){return '<div class="item"><span class="dot '+esc(i.severity)+'"></span><div class="grow"><div class="tag">'+esc(i.severityLabel)+'</div><b>'+esc(i.text)+'</b>'+(i.detail?'<div class="s num">'+esc(i.detail)+'</div>':'')+'</div></div>'}).join('')+'</div>'}
 function dataCard(d){var s=d.dataState;return '<div class="list"><div class="item"><span class="dot '+(s.ok?'ok':'warning')+'"></span><div class="grow"><b>'+esc(s.title)+'</b>'+(s.ok?'':'<div class="s">'+t('affected')+'</div>')+'</div></div>'+s.items.map(function(x){return '<div class="item"><span class="dot" style="opacity:0"></span><div class="grow s" style="margin:0">'+esc(x)+'</div></div>'}).join('')+'</div>'}
 function seg(){return '<div class="seg">'+state.dashboard.windows.map(function(w){return '<button data-days="'+w+'" class="'+(w===state.dashboard.period.requested?'on':'')+'">'+w+t('days')+'</button>'}).join('')+'</div>'}
 function tabs(){var list=['overview','insights','sources','support','settings'];if(state.admin)list.push('admin');return list}
 function shell(){var d=state.dashboard;var ws=state.workspaces.length>1?'<select class="ws" id="ws">'+state.workspaces.map(function(w){return '<option value="'+esc(w.id)+'"'+(w.id===d.workspace.id?' selected':'')+'>'+esc(w.name)+'</option>'}).join('')+'</select>':'';
  var business=d.insights.filter(function(i){return i.kind==='business'});var data=d.insights.filter(function(i){return i.kind==='data'});
  root.innerHTML='<div class="top"><div class="brand"><div class="mark">'+MARK+'</div><div><b>AERA</b><span>'+esc(d.workspace.name)+'</span></div></div>'+ws+'</div>'+
  '<section id="overview" class="section">'+seg()+kpis(d)+'<h2>'+t('whatChanged')+'</h2>'+insightList(business.slice(0,3),t('noChanges'))+'<h2>'+t('data')+'</h2>'+dataCard(d)+'</section>'+
  '<section id="insights" class="section">'+seg()+'<h1>'+t('changesTitle')+esc(d.period.label)+'</h1><p class="muted small">'+t('insightsIntro')+'</p><h2>'+t('sales')+'</h2>'+insightList(business,t('noChanges'))+'<h2>'+t('data')+'</h2>'+insightList(data,t('noDataProblems'))+'</section>'+
  '<section id="sources" class="section"><h1>'+t('tab_sources')+'</h1><p class="muted small">'+t('sourcesIntro')+'</p><div class="list" style="margin-top:16px">'+(d.connections.map(function(c){var bad=['degraded','action_required','rate_limited'].indexOf(c.status)>=0;var canSync=d.workspace.canManageIntegrations===true&&c.capabilities&&(c.capabilities.polling||c.capabilities.incrementalSync);return '<div class="item"><span class="dot '+(bad?'warning':'ok')+'"></span><div class="grow"><b>'+esc(c.displayName)+'</b><div class="s num">'+esc(c.statusLabel)+' · '+new Intl.NumberFormat(t('locale')).format(c.recordCount)+t('records')+'</div></div>'+(canSync?'<button class="btn sync" data-id="'+esc(c.id)+'">'+t('refresh')+'</button>':'')+'</div>'}).join('')||'<div class="note">'+t('noCrm')+'</div>')+'</div></section>'+
  '<section id="support" class="section"><h1>'+t('tab_support')+'</h1><p class="muted small">'+t('supportIntro')+'</p><div class="list" style="margin-top:16px"><form id="supportForm" class="form"><label class="field"><span>'+t('subject')+'</span><input class="input" name="subject" maxlength="120" placeholder="'+t('subjectPh')+'"></label><label class="field"><span>'+t('message')+'</span><textarea class="input" name="message" maxlength="4000" required placeholder="'+t('messagePh')+'"></textarea></label><button class="primary">'+t('send')+'</button><div id="supporterr" role="alert"></div></form></div><h2>'+t('tickets')+'</h2>'+(state.tickets.length?'<div class="list">'+state.tickets.map(function(tk){return '<div class="item"><span class="dot '+(tk.status==='resolved'?'ok':'warning')+'"></span><div class="grow"><b>'+esc(tk.subject)+'</b><div class="s">'+esc(tk.message)+'</div>'+(tk.adminReply?'<div class="s" style="color:var(--ink);margin-top:8px">AERA: '+esc(tk.adminReply)+'</div>':'')+'<div class="tag" style="margin-top:8px">'+(tk.status==='resolved'?t('answered'):t('inProgress'))+'</div></div></div>'}).join('')+'</div>':'<div class="list"><div class="note">'+t('noTickets')+'</div></div>')+'</section>'+
  '<section id="settings" class="section"><h1>'+t('tab_settings')+'</h1><p class="muted small">'+t('settingsIntro')+'</p><div class="list" style="margin-top:16px">'+toggle('digestEnabled',t('digest'),t('digestSub'))+toggle('criticalAlertsEnabled',t('alerts'),t('alertsSub'))+toggle('notificationsEnabled',t('all'),t('allSub'))+'</div><div class="list" style="margin-top:12px">'+languageRow()+'</div><button id="unlink" class="quiet">'+t('unlink')+'</button></section>'+
  '<section id="admin" class="section"></section>';
  renderNav();setActive();bind()}
 function toggle(k,title,s){return '<div class="toggle"><div><b style="font-weight:500">'+title+'</b><div class="small muted">'+s+'</div></div><button class="switch '+(state.preferences[k]?'on':'')+'" data-pref="'+k+'" role="switch" aria-checked="'+(state.preferences[k]?'true':'false')+'" aria-label="'+title+'"></button></div>'}
 function languageRow(){return '<div class="toggle"><div><b style="font-weight:500">'+t('language')+'</b><div class="small muted">'+t('languageSub')+'</div></div><div class="seg" style="margin:0" role="group" aria-label="'+t('language')+'">'+[['ru','Русский'],['en','English']].map(function(x){return '<button data-lang="'+x[0]+'" lang="'+x[0]+'" class="'+(lang===x[0]?'on':'')+'" aria-pressed="'+(lang===x[0]?'true':'false')+'">'+x[1]+'</button>'}).join('')+'</div></div>'}
 function renderNav(){var n=document.getElementById('nav');n.hidden=false;document.getElementById('navInner').innerHTML=tabs().map(function(x){return '<button data-tab="'+x+'" class="'+(x===tab?'on':'')+'"><svg viewBox="0 0 24 24">'+ICON[x]+'</svg>'+t('tab_'+x)+'</button>'}).join('');document.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){tab=b.getAttribute('data-tab');haptic();setActive();window.scrollTo(0,0)}})}
 function setActive(){if(tabs().indexOf(tab)<0)tab='overview';document.querySelectorAll('.section').forEach(function(x){x.classList.toggle('on',x.id===tab)});document.querySelectorAll('[data-tab]').forEach(function(x){x.classList.toggle('on',x.getAttribute('data-tab')===tab)});if(tab==='admin'&&state.admin)loadAdmin()}
 function loadAdmin(){var el=document.getElementById('admin');el.innerHTML='<div class="sk" style="height:180px;border-radius:16px"></div>';api('/v1/telegram/api/admin').then(function(a){
  el.innerHTML='<h1>'+t('adminTitle')+'</h1><div class="grid" style="margin-top:16px">'+Object.keys(a.stats).map(function(k){return '<div class="kpi"><div class="l">'+esc(t('stat_'+k)||k)+'</div><div class="v num">'+esc(a.stats[k])+'</div></div>'}).join('')+'</div><h2>'+t('stat_openTickets')+'</h2>'+(a.tickets.length?'<div class="list">'+a.tickets.map(function(tk){return '<div class="item"><div class="grow"><b>'+esc(tk.subject)+'</b><div class="s">'+esc(tk.message)+'</div><form class="reply form" style="padding:12px 0 0" data-id="'+esc(tk.id)+'"><textarea class="input" name="message" required placeholder="'+t('replyPh')+'"></textarea><button class="primary">'+t('replyClose')+'</button></form></div></div>'}).join('')+'</div>':'<div class="list"><div class="note">'+t('noOpenTickets')+'</div></div>')+
  '<h2>'+t('broadcast')+'</h2><div class="list"><form id="broadcast" class="form"><textarea class="input" name="message" maxlength="3500" required placeholder="'+t('broadcastPh')+'"></textarea><button class="primary">'+t('send')+'</button></form></div><h2>'+t('stat_workspaces')+'</h2><div class="list">'+a.workspaces.map(function(w){return '<div class="item"><span class="dot '+(w.degraded?'warning':'ok')+'"></span><div class="grow"><b>'+esc(w.name)+'</b><div class="s num">'+t('connectionsN')+w.connections+t('dataErrors')+w.qualityIssues+'</div></div></div>'}).join('')+'</div>';bindAdmin()}).catch(function(){el.innerHTML='<div class="error">'+t('adminFailed')+'</div>'})}
 function bind(){
  document.querySelectorAll('[data-days]').forEach(function(b){b.onclick=function(){days=Number(b.getAttribute('data-days'));haptic();load(true)}});
  var ws=document.getElementById('ws');if(ws)ws.onchange=function(e){api('/v1/telegram/api/workspace',{method:'POST',body:JSON.stringify({workspaceId:e.target.value})}).then(function(){haptic();return load(true)})};
  document.querySelectorAll('.sync').forEach(function(b){b.onclick=function(){b.disabled=true;b.textContent=t('refreshing');api('/v1/telegram/api/sync/'+encodeURIComponent(b.getAttribute('data-id')),{method:'POST',body:'{}'}).then(function(){haptic();b.textContent=t('started')}).catch(function(){b.disabled=false;b.textContent=t('refresh')})}});
  document.querySelectorAll('[data-pref]').forEach(function(b){b.onclick=function(){var k=b.getAttribute('data-pref');var v=!state.preferences[k];api('/v1/telegram/api/preferences',{method:'PATCH',body:JSON.stringify((function(){var o={};o[k]=v;return o})())}).then(function(){state.preferences[k]=v;b.classList.toggle('on',v);b.setAttribute('aria-checked',String(v));haptic()})}});
  document.querySelectorAll('[data-lang]').forEach(function(b){b.onclick=function(){var l=b.getAttribute('data-lang');if(l===lang)return;api('/v1/telegram/api/preferences',{method:'PATCH',body:JSON.stringify({language:l})}).then(function(){haptic();tab='settings';return load(true)})}});
  document.getElementById('supportForm').onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var f=new FormData(form),btn=form.querySelector('button');btn.disabled=true;btn.textContent=t('sending');api('/v1/telegram/api/support',{method:'POST',body:JSON.stringify({subject:f.get('subject'),message:f.get('message')})}).then(function(){try{tg.HapticFeedback.notificationOccurred('success')}catch(x){}tab='support';return load(true)}).catch(function(){btn.disabled=false;btn.textContent=t('send');document.getElementById('supporterr').innerHTML='<div class="error">'+t('sendFailed')+'</div>'})};
  document.getElementById('unlink').onclick=function(){tg.showConfirm(t('unlinkConfirm'),function(ok){if(ok)api('/v1/telegram/api/link',{method:'DELETE'}).then(function(){haptic();return load()})})}}
 function bindAdmin(){document.querySelectorAll('.reply').forEach(function(f){f.onsubmit=function(e){e.preventDefault();var d=new FormData(e.currentTarget);api('/v1/telegram/api/admin/tickets/'+encodeURIComponent(e.currentTarget.getAttribute('data-id'))+'/reply',{method:'POST',body:JSON.stringify({message:d.get('message')})}).then(function(){haptic();loadAdmin()})}});var b=document.getElementById('broadcast');if(b)b.onsubmit=function(e){e.preventDefault();var form=e.currentTarget;var d=new FormData(form);tg.showConfirm(t('broadcastConfirm'),function(ok){if(!ok)return;api('/v1/telegram/api/admin/broadcast',{method:'POST',body:JSON.stringify({message:d.get('message')})}).then(function(r){tg.showAlert(t('sentOf')+r.sent+t('of')+r.total);form.reset()})})}}
 function frozen(){document.getElementById('nav').hidden=true;root.innerHTML='<div class="center"><div><h1>'+t('frozenTitle')+'</h1><p class="muted">'+t('frozenBody')+'</p><a class="primary" style="display:inline-flex;margin-top:16px;text-decoration:none" href="'+SITE+'/account/billing" target="_blank" rel="noreferrer">'+t('frozenCta')+'</a></div></div>'}
 function load(quiet){if(!quiet)skeleton();return api('/v1/telegram/api/state?days='+days).then(function(s){state=s;if(state.language)setLang(state.language);if(!state.linked)login();else if(state.frozen)frozen();else shell()}).catch(function(){document.getElementById('nav').hidden=true;root.innerHTML='<div class="center"><div><h1>'+t('loadFailed')+'</h1><p class="muted">'+t('loadFailedBody')+'</p></div></div>'})}
 load();
})();
</script></body></html>`
}

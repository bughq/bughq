/**
 * Lightweight, opt-in-first browser/webview SDK for desktop apps
 * (Craft, Electron, Tauri, WKWebView, WebView2, WebKitGTK).
 *
 * Served from `GET /api/desktop-sdk.js` (and `GET /desktop-sdk.js`).
 *
 * Key design choices for desktop apps:
 *  - Opt-in by default (`enabled: false`): nothing leaves the device until
 *    the app explicitly turns reporting on, or the user clicks "Share report"
 *    (`captureReport({ ..., force: true })`).
 *  - Client-side PII scrubbing: `/Users/<name>/`, `/home/<name>/`, and
 *    `C:\Users\<name>\` are shortened to `~/` before serialization.
 *  - Offline outbox in `localStorage` (up to 25 events), flushed in one
 *    request to `POST /api/errors/batch` when back online.
 *  - Release health sessions via `POST /api/sessions`.
 */

export const DESKTOP_SDK_VERSION = '0.3.0'

export function buildDesktopSdkScript(origin: string): string {
  const safeOrigin = JSON.stringify(origin.replace(/\/+$/, ''))
  const version = JSON.stringify(DESKTOP_SDK_VERSION)

  // eslint-disable pickier/no-unused-vars -- template literal holds client-side JS source, not server declarations.
  return `(function(g){
  var DEFAULT_HOST=${safeOrigin};
  var SDK={name:'bughq.desktop.webview',version:${version}};
  var QUEUE_KEY='bughq:desktop:outbox';
  var cfg={key:'',host:DEFAULT_HOST,platform:'macos',release:'',environment:'production',enabled:false,contexts:null,sessionId:'',maxQueue:25,onBeforeSend:null};
  var crumbs=[];
  var wired=false;
  var sessionSent=false;

  function uuid(){
    if(g.crypto&&typeof g.crypto.randomUUID==='function')return g.crypto.randomUUID();
    return 'dsk_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
  }

  function scrubText(s){
    if(typeof s!=='string'||!s)return s;
    return s
      .replace(/\\/Users\\/[^\\/\\s'"\`<>),;:\\]]+/g,'~')
      .replace(/\\/home\\/[^\\/\\s'"\`<>),;:\\]]+/g,'~')
      .replace(/[A-Za-z]:\\\\Users\\\\[^\\\\\\s'"\`<>),;:\\]]+/g,'~')
      .replace(/\\bBearer\\s+[A-Za-z0-9._~+\\/-]{8,}=*/gi,'Bearer [redacted]')
      .replace(/\\bbughq_[A-Za-z0-9_-]{8,}\\b/g,'bughq_[redacted]');
  }

  function scrub(v,d){
    d=d||0;
    if(v==null)return v;
    if(typeof v==='string')return scrubText(v);
    if(typeof v!=='object')return v;
    if(d>=5)return '[truncated]';
    if(Array.isArray(v))return v.slice(0,50).map(function(x){return scrub(x,d+1);});
    var out={};
    var keys=Object.keys(v);
    for(var i=0;i<keys.length;i++){
      var k=keys[i];
      if(/^(?:password|secret|token|auth[_-]?key|api[_-]?key|authorization|cookie|private[_-]?key)$/i.test(k))out[k]='[redacted]';
      else out[k]=scrub(v[k],d+1);
    }
    return out;
  }

  function readQueue(){
    try{var raw=g.localStorage&&g.localStorage.getItem(QUEUE_KEY);var arr=raw?JSON.parse(raw):[];return Array.isArray(arr)?arr:[];}
    catch(_){return [];}
  }

  function writeQueue(list){
    try{if(g.localStorage)g.localStorage.setItem(QUEUE_KEY,JSON.stringify(list.slice(-cfg.maxQueue)));}catch(_){}
  }

  function enqueue(ev){
    var q=readQueue();
    q.push(ev);
    writeQueue(q);
  }

  function postJson(path,body){
    if(!cfg.key)return Promise.resolve({ok:false,reason:'missing-key'});
    var url=(cfg.host||DEFAULT_HOST).replace(/\\/+$/,'')+path;
    return g.fetch(url,{
      method:'POST',
      keepalive:true,
      headers:{'Content-Type':'application/json','X-BugHQ-Key':cfg.key},
      body:JSON.stringify(body)
    }).then(function(r){return {ok:r.ok,status:r.status};}).catch(function(e){return {ok:false,error:String(e&&e.message||e)};});
  }

  function startSession(){
    if(!cfg.enabled||!cfg.key||sessionSent)return Promise.resolve({ok:false,skipped:true});
    sessionSent=true;
    if(!cfg.sessionId)cfg.sessionId=uuid();
    return postJson('/api/sessions',{
      id:cfg.sessionId,
      platform:cfg.platform,
      release:cfg.release||undefined,
      environment:cfg.environment||'production',
      status:'ok',
      started_at:new Date().toISOString()
    });
  }

  function buildEvent(base){
    if(!cfg.sessionId)cfg.sessionId=uuid();
    var ev={
      platform:cfg.platform,
      type:scrubText(String(base.type||'Error')).slice(0,255),
      message:scrubText(String(base.message||'Unknown error')).slice(0,4096),
      stack:base.stack?scrubText(String(base.stack)):undefined,
      level:base.level||'error',
      release:cfg.release||undefined,
      environment:cfg.environment||'production',
      session:{id:cfg.sessionId},
      contexts:scrub(base.contexts||cfg.contexts||undefined),
      tags:scrub(base.tags||undefined),
      extra:scrub(base.extra||undefined),
      report:base.report?scrub(base.report):undefined,
      fingerprint:Array.isArray(base.fingerprint)?base.fingerprint.map(function(p){return scrubText(String(p));}):undefined,
      breadcrumbs:crumbs.slice(-30),
      sdk:SDK,
      timestamp:new Date().toISOString()
    };
    if(typeof cfg.onBeforeSend==='function'){
      try{ev=cfg.onBeforeSend(ev);}catch(_){}
    }
    return ev;
  }

  function sendEvent(ev,force){
    if(!ev)return Promise.resolve({ok:false,dropped:true});
    if(!cfg.enabled&&!force)return Promise.resolve({ok:false,skipped:true});
    if(!cfg.key)return Promise.resolve({ok:false,reason:'missing-key'});
    return postJson('/api/errors',ev).then(function(res){
      if(!res.ok&&(!res.status||res.status>=500||res.status===429))enqueue(ev);
      return res;
    });
  }

  function flush(){
    if(!cfg.enabled||!cfg.key)return Promise.resolve({ok:false,skipped:true,flushed:0});
    var q=readQueue();
    if(!q.length)return Promise.resolve({ok:true,flushed:0});
    var batch=q.slice(0,25);
    return postJson('/api/errors/batch',{platform:cfg.platform,release:cfg.release||undefined,environment:cfg.environment||'production',events:batch}).then(function(res){
      if(res.ok){
        writeQueue(q.slice(batch.length));
        return {ok:true,flushed:batch.length};
      }
      return {ok:false,flushed:0,status:res.status};
    });
  }

  function addBreadcrumb(crumb){
    if(!crumb||typeof crumb!=='object')return;
    crumbs.push({
      category:String(crumb.category||'ui').slice(0,64),
      message:scrubText(String(crumb.message||'')).slice(0,512),
      level:String(crumb.level||'info').slice(0,32),
      timestamp:new Date().toISOString()
    });
    if(crumbs.length>30)crumbs=crumbs.slice(-30);
  }

  function captureError(err,opts){
    opts=opts||{};
    var e=err&&err.error?err.error:err;
    var ev=buildEvent({
      type:opts.type||(e&&e.name)||'Error',
      message:opts.message||(e&&e.message)||String(e),
      stack:opts.stack||(e&&e.stack),
      level:opts.level||'error',
      tags:opts.tags,
      extra:opts.extra,
      fingerprint:opts.fingerprint
    });
    return sendEvent(ev,Boolean(opts.force));
  }

  function captureReport(opts){
    opts=opts||{};
    var issues=Array.isArray(opts.issues)?opts.issues.slice(0,50).map(function(x){return scrubText(String(x));}):[];
    var ev=buildEvent({
      type:opts.type||'DiagnosticReport',
      message:opts.title||opts.summary||'User diagnostic report',
      level:opts.level||'warning',
      tags:Object.assign({report_kind:'user_diagnostic',category:opts.category||'general'},opts.tags||{}),
      extra:opts.extra,
      fingerprint:opts.fingerprint||['desktop-report',cfg.platform,opts.category||'general',opts.title||'report'],
      report:{
        action:opts.category||opts.action||'general',
        summary:opts.summary||'',
        note:opts.note||'',
        issues:issues,
        diagnostics:opts.diagnostics||undefined
      }
    });
    return sendEvent(ev,Boolean(opts.force));
  }

  function wireUnhandled(){
    if(wired||typeof g.addEventListener!=='function')return;
    wired=true;
    g.addEventListener('error',function(ev){if(cfg.enabled)captureError(ev&&ev.error?ev.error:ev,{tags:{mechanism:'window.error'}});});
    g.addEventListener('unhandledrejection',function(ev){if(cfg.enabled)captureError(ev&&ev.reason?ev.reason:ev,{type:'UnhandledRejection',tags:{mechanism:'unhandledrejection'}});});
    g.addEventListener('online',function(){if(cfg.enabled)flush();});
  }

  var api={
    version:${version},
    init:function(options){
      options=options||{};
      if(typeof options.key==='string')cfg.key=options.key;
      if(typeof options.host==='string'&&options.host)cfg.host=options.host;
      if(typeof options.platform==='string'&&options.platform)cfg.platform=options.platform;
      if(typeof options.release==='string')cfg.release=options.release;
      if(typeof options.environment==='string'&&options.environment)cfg.environment=options.environment;
      if(typeof options.enabled==='boolean')cfg.enabled=options.enabled;
      if(options.contexts&&typeof options.contexts==='object')cfg.contexts=options.contexts;
      if(typeof options.sessionId==='string'&&options.sessionId)cfg.sessionId=options.sessionId;
      if(typeof options.maxQueue==='number'&&options.maxQueue>0)cfg.maxQueue=Math.min(50,Math.floor(options.maxQueue));
      if(typeof options.onBeforeSend==='function')cfg.onBeforeSend=options.onBeforeSend;
      if(options.captureUnhandled!==false)wireUnhandled();
      if(cfg.enabled){startSession();flush();}
      return api;
    },
    setEnabled:function(on){
      cfg.enabled=Boolean(on);
      if(cfg.enabled){startSession();flush();}
    },
    isEnabled:function(){return cfg.enabled;},
    scrub:scrub,
    addBreadcrumb:addBreadcrumb,
    startSession:startSession,
    captureError:captureError,
    captureReport:captureReport,
    flush:flush
  };

  g.BugHQDesktop=api;
})(typeof globalThis!=='undefined'?globalThis:window);`
}

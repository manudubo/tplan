// Usage: node scripts/perf/server.mjs & PERF_BASE=http://localhost:4175/tplan/ npx tsx scripts/perf/perf.mts out.json [slow4g|cpuonly] [reps] [landing,city-tokyo,dashboard,trip]
// Core Web Vitals sweep (FCP, LCP, CLS, TBT, INP, bytes) on an emulated Pixel 7, cold and warm (service worker). Env: CHROMIUM_PATH to use a specific browser, WAIT (ms), SHOT (screenshot path).
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import fs from 'fs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium, devices } = require('playwright');
const F = fileURLToPath(new URL('../../tests/e2e/fixtures/', import.meta.url));
const { mockKeycloakLoggedIn, mockKeycloakLoggedOut } = await import(F + 'mockKeycloak.ts');
const { mockApi } = await import(F + 'mockApi.ts');
const { stubMapThirdParty, stubWidgetApis } = await import(F + 'mockThirdParty.ts');
const { japanTrip, routeOwnerTrip } = await import(F + 'mockTripView.ts');

const BASE = process.env.PERF_BASE ?? 'http://localhost:4175/tplan/';
const OUT = process.argv[2];
const PROFILE = process.argv[3] || 'slow4g'; // slow4g | cpuonly
const REPS = +(process.argv[4] || 3);
const ONLY = process.argv[5] ? process.argv[5].split(',') : null;
const dev = { ...devices['Pixel 7'] };

const INIT = `(() => {
  const m = window.__m = { fcp:null, lcp:null, lcpInfo:null, shifts:[], longtasks:[], events:[] };
  const po=(type,cb,extra)=>{try{new PerformanceObserver(l=>l.getEntries().forEach(cb)).observe({type,buffered:true,...extra})}catch(e){}};
  po('paint',e=>{if(e.name==='first-contentful-paint')m.fcp=e.startTime});
  po('largest-contentful-paint',e=>{m.lcp=e.startTime;m.lcpInfo={tag:e.element&&e.element.tagName,id:e.element&&e.element.id,cls:e.element&&String(e.element.className).slice(0,60),url:e.url,size:e.size}});
  po('layout-shift',e=>{if(!e.hadRecentInput)m.shifts.push({t:e.startTime,v:e.value,src:(e.sources||[]).map(s=>({n:s.node&&(s.node.nodeName+'.'+String(s.node.className).slice(0,30)),p:s.previousRect&&[Math.round(s.previousRect.y),Math.round(s.previousRect.height)],c:s.currentRect&&[Math.round(s.currentRect.y),Math.round(s.currentRect.height)]}))})});
  po('longtask',e=>m.longtasks.push({s:e.startTime,d:e.duration}));
  po('event',e=>{if(e.interactionId>0)m.events.push({n:e.name,id:e.interactionId,d:e.duration,s:e.startTime,ps:e.processingStart,pe:e.processingEnd})},{durationThreshold:16});
})();`;

type Sc = { key:string; url:string; auth:boolean|'out'; setup?:(p:any)=>Promise<void>; tap?:string; mapSel?:string };
const trip = japanTrip();
const SC: Sc[] = [
  { key:'landing', url:'index.html', auth:'out', tap:'.hero-cta, a.btn, button' },
  { key:'city-tokyo', url:'tokyo.html', auth:'out', tap:'#day-selector button', mapSel:'#map .leaflet-tile-pane' },
  { key:'dashboard', url:'dashboard.html', auth:true, setup: async (p)=>{ await mockApi(p,{trips:[trip]}); }, tap:'#trips-grid .trip-card a' },
  { key:'trip', url:'trip.html?tripId=11', auth:true, setup: async (p)=>{ await mockApi(p); await routeOwnerTrip(p, trip, {}); }, mapSel:'#map .leaflet-tile-pane' },
];

function cdpThrottle(client:any){ return (async()=>{
  await client.send('Emulation.setCPUThrottlingRate',{rate:4});
  if(PROFILE==='slow4g') await client.send('Network.emulateNetworkConditions',{offline:false,latency:150,downloadThroughput:1.6*1024*1024/8,uploadThroughput:750*1024/8});
})(); }

async function prepare(ctx:any, sc:Sc){
  const page = await ctx.newPage();
  if(sc.auth===true) await mockKeycloakLoggedIn(page); else await mockKeycloakLoggedOut(page);
  if(sc.setup) await sc.setup(page);
  await stubMapThirdParty(page); await stubWidgetApis(page);
  return page;
}
async function run(browser:any, sc:Sc, warm:boolean){
  const ctx = await browser.newContext({ ...dev, serviceWorkers:'allow' });
  await ctx.addInitScript(INIT);
  const page = await prepare(ctx, sc);
  const client = await ctx.newCDPSession(page);
  if(warm){ // first visit to install SW + fill cache (unthrottled), then measure the repeat view
    await page.goto(BASE+sc.url,{waitUntil:'load'}); await page.waitForTimeout(2500);
  }
  await client.send('Network.enable'); await cdpThrottle(client);
  const reqs = new Map<string,any>(); let tiles=0;
  client.on('Network.requestWillBeSent',(e:any)=>{ reqs.set(e.requestId,{url:e.request.url,type:e.type,t:e.timestamp,prio:e.request.initialPriority}); });
  client.on('Network.responseReceived',(e:any)=>{const r=reqs.get(e.requestId); if(r){r.status=e.response.status;r.enc=e.response.headers['content-encoding']||e.response.headers['Content-Encoding'];r.fromSW=e.response.fromServiceWorker;r.fromDisk=e.response.fromDiskCache;r.cc=e.response.headers['cache-control']}});
  client.on('Network.loadingFinished',(e:any)=>{const r=reqs.get(e.requestId); if(r){r.bytes=e.encodedDataLength}});
  page.on('request',(r:any)=>{ if(r.url().includes('tile.openstreetmap.org')) tiles++; });
  const t0=Date.now();
  await page.goto(BASE+sc.url,{waitUntil:'load'});
  const loadMs=Date.now()-t0;
  if(sc.mapSel) await page.waitForSelector(sc.mapSel,{timeout:20000}).catch(()=>{});
  await page.waitForTimeout(+(process.env.WAIT||3500));
  // interaction for INP
  let tapped=false;
  if(sc.tap){ const loc=page.locator(sc.tap).first(); try{ await loc.scrollIntoViewIfNeeded({timeout:3000}); const b=await loc.boundingBox(); if(b){ await page.touchscreen.tap(b.x+b.width/2,b.y+b.height/2); tapped=true; await page.waitForTimeout(700);} }catch{} }
  if(process.env.SHOT) await page.screenshot({path:process.env.SHOT});
  const m = await page.evaluate(()=>{ const nav=performance.getEntriesByType('navigation')[0] as any; return {m:(window as any).__m, nav:{ttfb:nav.responseStart,dcl:nav.domContentLoadedEventEnd,load:nav.loadEventEnd}, dom:document.getElementsByTagName('*').length}; });
  const list=[...reqs.values()];
  const byType:Record<string,{n:number,b:number}>={}; let total=0;
  for(const r of list){ const b=r.bytes||0; total+=b; const k=r.type||'?'; byType[k]??={n:0,b:0}; byType[k].n++; byType[k].b+=b; }
  const origin=new URL(BASE).origin;
  const third=list.filter(r=>!r.url.startsWith(origin)&&!r.url.startsWith('data:')).map(r=>new URL(r.url).host);
  const fcp=m.m.fcp??0;
  const tbt=m.m.longtasks.filter((l:any)=>l.s>=fcp).reduce((a:number,l:any)=>a+Math.max(0,l.d-50),0);
  // CLS session window
  let cls=0,cur=0,first=0,last=0; for(const s of m.m.shifts){ if(cur&&(s.t-last>1000||s.t-first>5000)){cur=0} if(!cur){first=s.t} cur+=s.v; last=s.t; cls=Math.max(cls,cur); }
  const ev=new Map<number,number>(); for(const e of m.m.events){ ev.set(e.id,Math.max(ev.get(e.id)||0,e.d)); }
  const inp=[...ev.values()].sort((a,b)=>b-a)[0] ?? null;
  const res={sc:sc.key,warm,profile:PROFILE,fcp:Math.round(fcp),lcp:Math.round(m.m.lcp||0),lcpInfo:m.m.lcpInfo,cls:+cls.toFixed(4),clsSrc:m.m.shifts.filter((x:any)=>x.v>0.005),tbt:Math.round(tbt),longtasks:m.m.longtasks.length,longestTask:Math.round(Math.max(0,...m.m.longtasks.map((l:any)=>l.d))),inp,tapped,ttfb:Math.round(m.nav.ttfb),dcl:Math.round(m.nav.dcl),load:Math.round(m.nav.load),reqs:list.length,bytes:total,byType,third:[...new Set(third)],tiles,dom:m.dom,
    sw:list.filter(r=>r.fromSW).length, ext:list.filter(r=>/api\.open-meteo|allorigins|corsproxy/.test(r.url)).map(r=>r.url.split('?')[0])};
  await ctx.close(); return res;
}
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), headless:true, args:['--no-sandbox'] });
const all:any[]=[];
for(const sc of SC){ if(ONLY&&!ONLY.includes(sc.key))continue;
  for(const warm of [false,true]){ for(let i=0;i<(warm?Math.min(REPS,2):REPS);i++){ try{ const r=await run(browser,sc,warm); all.push(r); console.log(sc.key,warm?'warm':'cold',i,'fcp',r.fcp,'lcp',r.lcp,'cls',r.cls,'tbt',r.tbt,'inp',r.inp,'KB',(r.bytes/1024).toFixed(1),'reqs',r.reqs); }catch(e:any){ console.log('ERR',sc.key,warm,e.message.slice(0,200)); } } }
}
fs.writeFileSync(OUT, JSON.stringify(all,null,1)); await browser.close();

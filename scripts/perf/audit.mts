// Usage: PERF_BASE=http://localhost:4175/tplan/ npx tsx scripts/perf/audit.mts out.json
// Mobile accessibility / bfcache / CSS coverage probe on 5 pages (targets under 24 and 44px, reflow at 320, text spacing, focus). Env: CHROMIUM_PATH.
import { createRequire } from 'module';
import { fileURLToPath } from 'url'; import fs from 'fs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium, devices } = require('playwright');
const F = fileURLToPath(new URL('../../tests/e2e/fixtures/', import.meta.url));
const { mockKeycloakLoggedIn, mockKeycloakLoggedOut } = await import(F + 'mockKeycloak.ts');
const { mockApi } = await import(F + 'mockApi.ts');
const { stubMapThirdParty, stubWidgetApis } = await import(F + 'mockThirdParty.ts');
const { japanTrip, routeOwnerTrip } = await import(F + 'mockTripView.ts');
const BASE=process.env.PERF_BASE ?? 'http://localhost:4175/tplan/'; const OUT=process.argv[2];
const trip=japanTrip();
const nc=async(b:any,o:any)=>{const c=await b.newContext(o);await c.addInitScript('window.__name=(f)=>f');return c};
const pages=[
 {k:'landing',u:'index.html',auth:false},{k:'city-tokyo',u:'tokyo.html',auth:false},
 {k:'dashboard',u:'dashboard.html',auth:true,setup:async(p:any)=>{await mockApi(p,{trips:[trip]})}},
 {k:'trip',u:'trip.html?tripId=11',auth:true,setup:async(p:any)=>{await mockApi(p);await routeOwnerTrip(p,trip,{})}},
 {k:'profile',u:'profile.html',auth:true,setup:async(p:any)=>{await mockApi(p)}},
];
async function open(browser:any,pg:any,opts:any={}){
  const ctx=await nc(browser,{...devices['Pixel 7'],...opts}); const page=await ctx.newPage();
  if(pg.auth) await mockKeycloakLoggedIn(page); else await mockKeycloakLoggedOut(page);
  if(pg.setup) await pg.setup(page); await stubMapThirdParty(page); await stubWidgetApis(page);
  await page.goto(BASE+pg.u,{waitUntil:'load'}); await page.waitForTimeout(2500); return {ctx,page};
}
const browser=await chromium.launch({...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),headless:true,args:['--no-sandbox']});
const out:any={};
for(const pg of pages){
  const r:any=out[pg.k]={};
  // A: CSS coverage
  {const ctx=await nc(browser,{...devices['Pixel 7']});const page=await ctx.newPage();
   if(pg.auth) await mockKeycloakLoggedIn(page); else await mockKeycloakLoggedOut(page);
   if(pg.setup) await pg.setup(page); await stubMapThirdParty(page); await stubWidgetApis(page);
   await page.coverage.startCSSCoverage({resetOnNavigation:false});
   await page.goto(BASE+pg.u,{waitUntil:'load'}); await page.waitForTimeout(3000);
   const cov=await page.coverage.stopCSSCoverage();
   r.css=cov.map((c:any)=>{let used=0;for(const x of c.ranges)used+=x.end-x.start;return {url:c.url.split('/').pop(),total:c.text.length,used}}).filter((x:any)=>x.total>0);
   await ctx.close();}
  // C: a11y
  const {ctx,page}=await open(browser,pg);
  r.targets=await page.evaluate(()=>{
    const out:any[]=[];const seen=new Set();
    const walk=(root:any)=>{ root.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[tabindex="0"]').forEach((el:any)=>{
      const b=el.getBoundingClientRect(); const cs=getComputedStyle(el); if(b.width===0||b.height===0||cs.visibility==='hidden')return;
      out.push({tag:el.tagName.toLowerCase(),cls:String(el.className).slice(0,40),txt:(el.getAttribute('aria-label')||el.textContent||'').trim().slice(0,24),w:Math.round(b.width),h:Math.round(b.height),inline:cs.display==='inline'&&el.tagName==='A'});});
      root.querySelectorAll('*').forEach((e:any)=>{if(e.shadowRoot)walk(e.shadowRoot)}); };
    walk(document); return out;});
  r.small24=r.targets.filter((t:any)=>(t.w<24||t.h<24)&&!t.inline); r.small44=r.targets.filter((t:any)=>(t.w<44||t.h<44)&&!t.inline).length; r.nTargets=r.targets.length; delete r.targets;
  r.noZoomBlock=await page.evaluate(()=>!/user-scalable=no|maximum-scale=1\b/.test(document.querySelector('meta[name=viewport]')!.getAttribute('content')||''));
  r.landmarks=await page.evaluate(()=>({main:document.querySelectorAll('main,[role=main]').length,nav:document.querySelectorAll('nav,[role=navigation],travel-nav').length,h1:document.querySelectorAll('h1').length,skip:!!document.querySelector('.skip-link'),lang:document.documentElement.lang,mapRole:document.getElementById('map')?.getAttribute('role')||null,imgNoAlt:[...document.querySelectorAll('img')].filter(i=>!i.hasAttribute('alt')).length,btnNoName:[...document.querySelectorAll('button')].filter(b=>!(b.textContent||'').trim()&&!b.getAttribute('aria-label')&&!b.getAttribute('title')).length}));
  // focus not obscured: tab through
  r.focusObscured=[];
  await page.evaluate(()=>(document.activeElement as any)?.blur?.());
  for(let i=0;i<40;i++){ await page.keyboard.press('Tab'); const res=await page.evaluate(()=>{let el:any=document.activeElement;while(el&&el.shadowRoot&&el.shadowRoot.activeElement)el=el.shadowRoot.activeElement; if(!el||el===document.body)return null;
      const b=el.getBoundingClientRect(); if(b.width===0)return {skip:true}; const cx=b.x+b.width/2,cy=b.y+b.height/2; if(cy<0||cy>innerHeight||cx<0||cx>innerWidth)return {off:true,txt:el.textContent?.trim().slice(0,20)};
      let top:any=document.elementFromPoint(cx,cy); while(top&&top.shadowRoot){const t=top.shadowRoot.elementFromPoint(cx,cy); if(!t||t===top)break; top=t}
      const covered=top&&top!==el&&!el.contains(top)&&!top.contains(el); return {covered,txt:(el.getAttribute('aria-label')||el.textContent||'').trim().slice(0,20),by:covered?(top.tagName+'.'+String(top.className).slice(0,30)):null,pos:getComputedStyle(top).position};});
    if(res&&(res as any).covered) r.focusObscured.push(res); }
  // reflow @320 and text spacing
  await page.setViewportSize({width:320,height:568}); await page.waitForTimeout(500);
  r.reflow320=await page.evaluate(()=>({sw:document.documentElement.scrollWidth,iw:innerWidth,wide:[...document.querySelectorAll('body *')].filter((e:any)=>e.getBoundingClientRect().right>innerWidth+1&&getComputedStyle(e).position!=='fixed').slice(0,5).map((e:any)=>e.tagName+'.'+String(e.className).slice(0,30))}));
  await page.addStyleTag({content:'*{line-height:1.5 !important;letter-spacing:.12em !important;word-spacing:.16em !important} p{margin-bottom:2em !important}'}); await page.waitForTimeout(400);
  r.textSpacing=await page.evaluate(()=>({sw:document.documentElement.scrollWidth,iw:innerWidth,clipped:[...document.querySelectorAll('body *')].filter((e:any)=>{const cs=getComputedStyle(e);return (cs.overflow==='hidden'||cs.overflowX==='hidden')&&(e.scrollHeight>e.clientHeight+2||e.scrollWidth>e.clientWidth+2)&&e.clientHeight>0&&cs.textOverflow!=='ellipsis'}).slice(0,6).map((e:any)=>e.tagName+'.'+String(e.className).slice(0,30))}));
  await ctx.close();
  console.log('done',pg.k);
}
// B: bfcache
out.bfcache={};
const b2=await chromium.launch({...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),headless:true,args:['--no-sandbox','--enable-features=BackForwardCache'],ignoreDefaultArgs:['--disable-back-forward-cache']});
for(const pg of pages){
  const ctx=await nc(b2,{...devices['Pixel 7']});const page=await ctx.newPage();
  if(pg.auth) await mockKeycloakLoggedIn(page); else await mockKeycloakLoggedOut(page);
  if(pg.setup) await pg.setup(page); await stubMapThirdParty(page); await stubWidgetApis(page);
  await page.goto(BASE+pg.u,{waitUntil:'load'}); await page.waitForTimeout(2500);
  await page.evaluate(()=>{(window as any).__bf=1;(window as any).__pageshow=[];window.addEventListener('pageshow',(e:any)=>(window as any).__pageshow.push(e.persisted))});
  const cdp=await ctx.newCDPSession(page); const nr:any[]=[]; await cdp.send('Page.enable'); cdp.on('Page.backForwardCacheNotUsed',(e:any)=>nr.push(e.notRestoredExplanations));
  await page.goto(BASE+'privacy.html',{waitUntil:'load'}); await page.waitForTimeout(800);
  await page.goBack({waitUntil:'commit'}); await page.waitForTimeout(1500);
  out.bfcache[pg.k]={restored:await page.evaluate(()=>(window as any).__bf===1),notRestored:nr.flat().map((x:any)=>x.type+':'+x.reason)};
  await ctx.close();
}
fs.writeFileSync(OUT,JSON.stringify(out,null,1)); await browser.close(); await b2.close();

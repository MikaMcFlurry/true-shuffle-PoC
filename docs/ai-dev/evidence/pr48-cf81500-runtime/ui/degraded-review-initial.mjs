import { chromium } from '/workspace/review-141-source/node_modules/playwright/index.mjs';
import fs from 'node:fs/promises';
const root='https://true-shuffle.mikahertler-72c.workers.dev',out='/workspace/review-evidence-141/ui';
const b=await chromium.launch({executablePath:'/usr/bin/chromium',args:['--no-sandbox']});
const rows=[];
for (const width of [390,1440]) for(const mode of ['day','night']) {
 const c=await b.newContext({viewport:{width,height:width===390?844:1000},reducedMotion:'reduce',colorScheme:mode==='day'?'light':'dark',locale:'de-DE'});await c.addInitScript(m=>localStorage.setItem('ts-illumination',m),mode);
 const p=await c.newPage();const errors=[];p.on('pageerror',e=>errors.push(e.message));
 let release;const hold=new Promise(r=>release=r);await p.route('**/api/state*',async r=>{await hold;await r.abort('failed');});
 await p.goto(root);await p.getByRole('heading',{name:'Deine Musik wird geladen'}).waitFor();
 const pending=await p.locator('[aria-busy=true]').isVisible();await p.screenshot({path:`${out}/pending-${width}-${mode}.png`,fullPage:true});release();
 await p.getByRole('heading',{name:'Verbindung unterbrochen'}).waitFor();const retry=p.getByRole('button',{name:'Nochmal versuchen'});await retry.waitFor();
 await p.screenshot({path:`${out}/error-${width}-${mode}.png`,fullPage:true});
 await p.unroute('**/api/state*');await retry.click();await p.getByRole('link',{name:'Mit Spotify anmelden',exact:true}).waitFor();
 await c.setOffline(true);await p.waitForFunction(()=>document.body.innerText.includes('Offline'));
 await p.screenshot({path:`${out}/offline-${width}-${mode}.png`,fullPage:true});const offline=await p.getByRole('status').allTextContents();await c.setOffline(false);
 await p.goto(root);await p.getByRole('link',{name:'Mit Spotify anmelden',exact:true}).waitFor();await p.keyboard.press('Tab');await p.keyboard.press('Enter');
 await p.waitForFunction(()=>document.activeElement?.tagName==='H1');const skip=await p.evaluate(()=>({tag:document.activeElement.tagName,id:document.activeElement.id}));
 await p.goto(root+'/history');await p.getByRole('link',{name:'Mit Spotify anmelden',exact:true}).waitFor();const nav=await p.locator('h1').innerText();
 rows.push({width,mode,pending,error_retry_recovers:true,offline,skip,anonymous_history:nav,errors,overflow:await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth)});await c.close();
}
await b.close();await fs.writeFile(out+'/degraded-results.json',JSON.stringify({observed_at:new Date().toISOString(),note:'Public static app, browser-local API failure/pending/offline simulation; no production mutation or Spotify request',rows},null,2));console.log(JSON.stringify(rows));

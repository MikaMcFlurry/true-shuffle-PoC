import { chromium } from '/workspace/review-141-source/node_modules/playwright/index.mjs';
import fs from 'node:fs/promises';
const out='/workspace/review-evidence-141/ui';
const root='https://true-shuffle.mikahertler-72c.workers.dev';
const browser=await chromium.launch({executablePath:'/usr/bin/chromium',headless:true,args:['--no-sandbox']});
const results=[];
for (const width of [390,1440]) for (const mode of ['day','night']) {
 const context=await browser.newContext({viewport:{width,height:width===390?844:1000},locale:'de-DE',colorScheme:mode==='day'?'light':'dark',reducedMotion:'reduce'});
 await context.addInitScript(m=>localStorage.setItem('ts-illumination',m),mode);
 const p=await context.newPage(); const errors=[]; p.on('pageerror',e=>errors.push(e.message));
 const response=await p.goto(root); await p.getByRole('link',{name:'Mit Spotify anmelden',exact:true}).waitFor();
 await p.screenshot({path:`${out}/public-${width}-${mode}.png`,fullPage:true});
 await p.keyboard.press('Tab');
 const firstFocus=await p.evaluate(()=>({tag:document.activeElement.tagName,text:document.activeElement.textContent.trim(),visible:!!document.activeElement.getClientRects().length}));
 const layout=await p.evaluate(()=>({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,body:document.body.innerText,links:[...document.querySelectorAll('a')].map(a=>({text:a.textContent.trim(),href:a.getAttribute('href')})),buttons:[...document.querySelectorAll('button')].map(b=>({text:b.textContent.trim(),label:b.getAttribute('aria-label')})),illumination:document.documentElement.dataset.illumination,bg:getComputedStyle(document.body).backgroundColor}));
 await p.keyboard.press('Enter');
 const afterSkip=await p.evaluate(()=>({tag:document.activeElement.tagName,id:document.activeElement.id}));
 await p.goto(root+'/?login=not_allowed');await p.getByRole('status').filter({hasText:'nicht freigeschaltet'}).waitFor();
 const warnOverflow=await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
 await p.screenshot({path:`${out}/public-error-${width}-${mode}.png`,fullPage:true});
 results.push({width,mode,status:response.status(),errors,firstFocus,afterSkip,layout,warnOverflow});
 await context.close();
}
await browser.close();await fs.writeFile(out+'/public-results.json',JSON.stringify({observed_at:new Date().toISOString(),subject:'cf81500d370023c59705b5df3e8c8662cb1430b8',results},null,2));
console.log(JSON.stringify(results.map(r=>({width:r.width,mode:r.mode,status:r.status,errors:r.errors,firstFocus:r.firstFocus,afterSkip:r.afterSkip,overflow:r.layout.scroll>r.layout.client,warnOverflow:r.warnOverflow,bg:r.layout.bg}))));

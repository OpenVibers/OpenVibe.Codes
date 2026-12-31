'use strict';
// Mount the public explanatory output with the existing Codes stylesheet, no live requests or actions.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {parseHTML}=require('linkedom');
const h=require('openvibe-shared/browser-harness');
const {createPageRoutes}=require('../server/http/pages');
if(!h.findChrome()||process.env.OV_SKIP_BROWSER==='1'){
    if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');
    console.log('explanatory-prose-names-chrome: skipped (no Chrome)');process.exit(0);
}
const config={nodeEnv:'test',baseUrl:'https://example.invalid',networkUrl:'https://example.invalid',git:{internalUrl:'https://example.invalid',publicUrl:'https://example.invalid'}};
const pages=createPageRoutes({config,harnesses:{list:()=>[]},publicFetch:async()=>({ok:true,json:async()=>({entries:[{subject:'Read openvibe.chat for help',url:'https://github.com/OpenVibers/Fixture/commit/abc',deployed_at:'2026-12-30'}]})})}).publicViews;
const css=fs.readFileSync(path.join(__dirname,'../public/css/codes.css'),'utf8');
(async()=>{
    const start=parseHTML(String(pages.start().body)).document;
    const row=[...start.querySelectorAll('tr')].find(r=>r.textContent.includes('of your project on'));
    assert.ok(row,'actual explanatory help row');
    const updates=parseHTML(String((await pages.updates()).body)).document;
    const link=[...updates.querySelectorAll('a')].find(a=>a.getAttribute('href')==='https://github.com/OpenVibers/Fixture/commit/abc');
    assert.ok(link,'actual generated visible label');
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'ov-explanatory-prose-')),args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280])for(const mode of ['dark','light']){
            const p=await h.openPage(browser,await browser.newContext(),{width,height:844});
            try{
                const palette=mode==='dark'?'--bg-primary:#0b1220;--bg-card:#111a2c;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3;--border:#1f2d47;--accent:#8ab4ff':'--bg-primary:#f6f8fb;--bg-card:#fff;--text-primary:#0f172a;--text-secondary:#334155;--text-muted:#5b6b82;--border:#d5dde8;--accent:#2563eb';
                const html=`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'"><style>:root{${palette};--ov-move:0}body{margin:0;padding:12px;font:16px system-ui;background:var(--bg-primary);color:var(--text-primary)}${css}</style></head><body><main class="prose"><p>${link.outerHTML}</p><div class="table-wrap"><table><thead><tr><th>Agent</th><th>Help</th></tr></thead><tbody>${row.outerHTML}</tbody></table></div></main><script>window.actions=0;document.addEventListener('click',e=>{if(e.target.closest('a')){e.preventDefault();window.actions++;}});</script></body></html>`;
                await p.goto('data:text/html;base64,'+Buffer.from(html).toString('base64'));
                const where=width+' '+mode;
                const out=await p.evaluate(`(()=>{const a=document.querySelector('main>p a'), row=document.querySelector('tbody tr'), rect=a.getBoundingClientRect();return {label:a.textContent,link:a.getAttribute('href'),help:row.textContent,code:[...row.querySelectorAll('code')].map(x=>x.textContent),wide:document.documentElement.scrollWidth>innerWidth,rect:rect.toJSON()};})()`);
                assert.equal(out.label,'Read OpenVibe.Chat for help');assert.equal(out.link,'https://github.com/OpenVibers/Fixture/commit/abc');
                assert.match(out.help,/of your project on OpenVibe\.Services with/);assert.ok(out.code.includes('ai.app.run'),'code remains literal');
                assert.ok(!out.wide&&out.rect.width>0&&out.rect.height>0,where+' copy fits, link visible');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await p.evaluate('document.activeElement.textContent'),'Read OpenVibe.Chat for help',where+' keyboard can focus unchanged link');
                await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await h.eventually(async()=>assert.equal(await p.evaluate('window.actions'),1,where+' Enter emits local link intent'));
                if(width===390){const r=out.rect,x=r.x+r.width/2,y=r.y+r.height/2;await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await h.eventually(async()=>assert.equal(await p.evaluate('window.actions'),2,where+' touch emits local link intent'));}
                console.log(where+': approved visible words, literal code, same href, no overflow, keyboard/touch local intent');
            }finally{await p.close();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});

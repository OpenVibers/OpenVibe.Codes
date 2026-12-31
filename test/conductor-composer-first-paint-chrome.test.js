'use strict';
// Use the actual conductor route's asset declaration and normal document renderer,
// then mount its composer with a local, display-only form. No agent or account backend.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const source = fs.readFileSync(path.join(__dirname, '../server/http/c4.js'), 'utf8');
const route = source.match(/page\(req, res, 'Orchestrator', wrap\(content\), \{([^\n]*)\}\);/);
assert.ok(route, 'the conductor session renders its assets');
const list = (name) => [...(route[1].match(new RegExp('\\b' + name + ':\\s*\\[([^\\]]*)\\]'))?.[1] || '').matchAll(/'([^']+)'/g)].map(m=>m[1]);
const styles = list('styles');
assert.ok(styles.includes('ov-composer.css'), 'the conductor links the composer stylesheet before its scripts');

const h = require('openvibe-shared/browser-harness');
const serve = require('openvibe-shared/serve');
const { renderPage, raw } = require('../server/render/layout');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');
const form = '<form data-ovc-compose data-c4-model-options="[]" method="post" action="/fixture" data-c4-conductor-form><label for="c4-message">What next?</label><textarea id="c4-message" name="text"></textarea><div class="c4-conductor-actions"><button type="submit">Send</button></div></form>';
const printed = renderPage({ config: { baseUrl: 'https://fixture.invalid' }, path: '/conductor', title: 'Fixture conductor', body: raw(form), styles,
    sharedScripts: list('sharedScripts'), scripts: list('scripts') });
const head = printed.slice(0, printed.indexOf('</head>'));
const tags = [...head.matchAll(/<link\b[^>]*>/g)].map(x=>x[0]).filter(x=>x.includes('ov-composer.css'));
assert.equal(tags.length, 1, 'one printed composer stylesheet');
assert.match(tags[0], /\bid="ovc-styles"/, 'the shared composer recognizes the printed link');
assert.ok(tags[0].includes(serve.url('ov-composer.css')), 'uses the pinned asset address');
assert.ok(head.indexOf(tags[0]) < head.indexOf('ov-composer.js'), 'stylesheet precedes shared script');
const script = [...head.matchAll(/<script\b[^>]*src="[^"]+"[^>]*><\/script>/g)].map(x=>x[0]);
const sharedJs=script.find(s=>s.includes('/shared/ov-composer.js')), ownJs=script.find(s=>s.includes('/js/composer.js'));
assert.ok(sharedJs && ownJs, 'actual document declares shared and own composer scripts');

(async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('required Chrome missing');
        console.log('conductor-composer-first-paint: skipped'); return;
    }
    const sharedPath = path.dirname(require.resolve('openvibe-shared/package.json'));
    const probe = '<script>let composer;Object.defineProperty(window,"OpenVibeComposer",{configurable:true,get(){return composer},set(v){composer=v;const mount=v.mount;v.mount=function(){const l=document.getElementById("ovc-styles");window.beforeMount={loaded:!!(l&&l.sheet),links:document.querySelectorAll("link[href*=ov-composer]").length};return mount.apply(this,arguments)}}});document.addEventListener("submit",e=>{e.preventDefault();window.fixtureSubmits=(window.fixtureSubmits||0)+1;});</script>';
    const server = http.createServer((req,res)=>{
        const u=new URL(req.url,'http://fixture');
        if(u.pathname==='/'){
            const t=BUILTIN_THEMES.find(x=>x.id===u.searchParams.get('theme')) || BUILTIN_THEMES[0];
            const vars=Object.entries(deriveTokens(t.variables,t.mode)).filter(([k])=>k.startsWith('--')).map(([k,v])=>k+':'+v).join(';');
            res.setHeader('Content-Type','text/html');
            return res.end('<!doctype html><html data-theme-mode="'+t.mode+'" data-ov-motion="off"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{'+vars+'}body{margin:0;padding:12px;background:var(--bg-primary);color:var(--text-primary)}</style>'+tags[0]+probe+sharedJs+ownJs+'</head><body>'+form+'</body></html>');
        }
        if(u.pathname==='/shared/ov-composer.css'||u.pathname==='/shared/ov-composer.js'){
            res.setHeader('Content-Type',u.pathname.endsWith('.css')?'text/css':'text/javascript');
            return res.end(fs.readFileSync(path.join(sharedPath,path.basename(u.pathname))));
        }
        if(u.pathname==='/js/composer.js'){res.setHeader('Content-Type','text/javascript');return res.end(fs.readFileSync(path.join(__dirname,'../public/js/composer.js')));}
        res.statusCode=404;res.end();
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'codes-composer-paint-'));
    const browser=await h.launch({tmpDir,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']){
            const ctx=await browser.newContext(), p=await h.openPage(browser,ctx,{width,height:900,block:['https://*']});
            try {
                await p.goto('http://127.0.0.1:'+server.address().port+'/?theme='+theme,{maxMs:6000});
                await h.eventually(async()=>assert.ok(await p.evaluate('!!document.querySelector("form.ovc-v2")')));
                const got=await p.evaluate(`(()=>{const f=document.querySelector('form.ovc-v2'), t=f.querySelector('textarea'), b=f.querySelector('[data-ovt-send]');t.focus();const r=b.getBoundingClientRect();return {before:window.beforeMount, links:document.querySelectorAll('link[href*=ov-composer]').length, overflow:document.documentElement.scrollWidth>innerWidth+1, focus:document.activeElement===t, button:[r.width,r.height]};})()`);
                assert.deepEqual(got.before,{loaded:true,links:1},'sheet loaded at first mount');
                assert.equal(got.links,1,'Shared did not add a second stylesheet');
                assert.ok(!got.overflow && got.focus && got.button.every(n=>n>=44), JSON.stringify(got));
                // Native keyboard and pointer events on the presentation fixture; its submit event is intercepted above.
                const hit=await p.evaluate(`(()=>{const f=document.querySelector('form.ovc-v2'),t=f.querySelector('textarea'),b=f.querySelector('[data-ovt-send]');t.value='Display only fixture';t.dispatchEvent(new Event('input',{bubbles:true}));t.focus();b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button')===b};})()`);
                assert.ok(hit.hit,'the button is touchable');
                await p.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
                await h.eventually(async()=>assert.equal(await p.evaluate('window.fixtureSubmits||0'),1));
                if(width<700){
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:hit.x,y:hit.y}]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await p.send('Input.dispatchMouseEvent',{type:'mousePressed',x:hit.x,y:hit.y,button:'left',clickCount:1});
                    await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:hit.x,y:hit.y,button:'left',clickCount:1});
                }
                await h.eventually(async()=>assert.equal(await p.evaluate('window.fixtureSubmits||0'),2));
                console.log('conductor composer first paint',width,theme,got);
            } finally {await p.close();await ctx.dispose();}
        }
    } finally {await browser.close();server.close();fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});

'use strict';
// Own public explanatory builders only; never start a Codes task, service, or network request.
const assert=require('node:assert/strict');
const {createPageRoutes}=require('../server/http/pages');
const render=require('../server/render/markdown');
const config={nodeEnv:'test',baseUrl:'https://example.invalid',networkUrl:'https://example.invalid',git:{internalUrl:'https://example.invalid',publicUrl:'https://example.invalid'}};
let reads=0;
const pages=createPageRoutes({config,harnesses:{list:()=>[]},publicFetch:async()=>{reads++;return {ok:true,json:async()=>({entries:[{subject:'Read openvibe.chat for help',url:'https://github.com/OpenVibers/Fixture/commit/abc',deployed_at:'2026-12-30'}]})};}}).publicViews;
(async()=>{
    const start=String(pages.start().body);
    assert.ok(start.includes('of your project on OpenVibe.Services with <code>ai.app.run</code>'),'the served explanatory help names OpenVibe.Services');
    assert.match(start,/<code>openvibe-codes<\/code>/,'package stays a code span');
    const updates=String((await pages.updates()).body);
    assert.ok(updates.includes('Read OpenVibe.Chat for help'),'generated public explanatory label uses approved names');
    assert.match(updates,/href="https:\/\/github\.com\/OpenVibers\/Fixture\/commit\/abc"/,'the address is unchanged');
    assert.equal(reads,1,'the fixture supplied one answer, not an external request');
    const input='Openvibe is here. Read openvibe.chat and `openvibe-sdk`. [openvibe.network](https://openvibe.network/path?Name=openvibe.chat).\n\n```sh\nshow openvibe.chat\n```';
    const own=render.explanatoryMarkdown(input);
    assert.match(own,/<p>OpenVibe is here\. Read OpenVibe\.Chat and <code>openvibe-sdk<\/code>/);
    assert.match(own,/href="https:\/\/openvibe\.network\/path\?Name=openvibe\.chat"[^>]*>OpenVibe\.Network<\/a>/);
    assert.match(own,/<code[^>]*>show openvibe\.chat\s*<\/code>/,'fenced literal unchanged');
    assert.match(render.markdown(input),/Openvibe is here\. Read openvibe\.chat/,'non-explanatory authored markup is unchanged');
    assert.ok(String(pages.modelPlans().body).includes('OpenVibe.AI'),'own model plan page still draws');
    assert.ok(String(pages.policyDoc('contributor-ladder').body).includes('OpenVibe.SDK'),'own policy page still draws');
    console.log('explanatory-prose-names: own visible prose normalized, authored text, code and exact URLs unchanged');
})().catch(e=>{console.error(e);process.exit(1);});

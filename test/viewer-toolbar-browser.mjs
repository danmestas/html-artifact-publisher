import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startWorker,createArtifact,freePort} from './helpers/worker.mjs';

const exec=promisify(execFile);
test('location and discussion icons remain centered in phone and desktop toolbar buttons',{timeout:120000},async t=>{
  if(process.env.RENDERED_COPY_BROWSER_QA!=='1')return t.skip('RENDERED_COPY_BROWSER_QA=1 enables viewer browser QA');
  const state=mkdtempSync(join(tmpdir(),'viewer-toolbar-'));
  const session='viewer-toolbar-'+process.pid;
  const chrome=process.env.AGENT_BROWSER_EXECUTABLE_PATH||(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome');
  const headed=process.env.AGENT_BROWSER_HEADED==='1';
  const run=async(...args)=>{
    try{return(await exec('agent-browser',['--session',session,'--executable-path',chrome,...(headed?['--headed']:[]),...args],{timeout:30000,env:{...process.env,AGENT_BROWSER_IDLE_TIMEOUT_MS:'120000'}})).stdout;}
    catch{throw Error('Browser command failed: '+args[0]);}
  };
  const evaluate=async code=>{const response=JSON.parse(await run('--json','eval',code));assert.equal(response.success,true);return response.data.result;};
  let app;
  try{
    app=await startWorker(state);
    const artifact=await createArtifact(app.base,app.owner,'<!doctype html><html><body><h1>Toolbar fixture</h1></body></html>');
    await run('open',artifact.commentUrl);await run('wait','#commentsBtn:not([hidden])');
    for(const width of [320,375,390,640,641,1024]){
      await run('set','viewport',String(width),'844');
      for(const theme of ['light','dark'])for(const pressed of [false,true]){
        const geometry=await evaluate(`(()=>{
          document.documentElement.dataset.theme=${JSON.stringify(theme)};
          const button=document.getElementById('commentsBtn');button.setAttribute('aria-pressed',${JSON.stringify(String(pressed))});
          const measure=(el,children)=>{const b=el.getBoundingClientRect(),boxes=children.map(c=>c.getBoundingClientRect());const left=Math.min(...boxes.map(r=>r.left)),right=Math.max(...boxes.map(r=>r.right)),top=Math.min(...boxes.map(r=>r.top)),bottom=Math.max(...boxes.map(r=>r.bottom));return{dx:(left+right-b.left-b.right)/2,dy:(top+bottom-b.top-b.bottom)/2,width:b.width,height:b.height};};
          const discussion=document.getElementById('discussionsBtn'),count=document.getElementById('commentCount');
          count.textContent='';const empty=measure(discussion,[discussion.querySelector('svg')]);
          count.textContent='12';const counted=measure(discussion,[discussion.querySelector('svg'),count]);
          return{location:measure(button,[button.querySelector('svg')]),empty,counted};
        })()`);
        for(const name of ['location','empty','counted']){
          const box=geometry[name];
          assert.ok(Math.abs(box.dx)<=0.5,`${name} horizontally centered at ${width}px (${theme}, pressed=${pressed}): offset ${box.dx}px`);
          assert.ok(Math.abs(box.dy)<=0.5,`${name} vertically centered at ${width}px`);
          if(width<=640){assert.ok(box.width>=44,`${name} preserves 44px tap width`);assert.ok(box.height>=44,`${name} preserves 44px tap height`);}
        }
      }
    }
  }finally{
    try{await run('close');}catch{/* preserve original failure */}
    app?.stop();rmSync(state,{recursive:true,force:true});
  }
});

test('share panel explains why the reader can edit (owner, instance owner, named editor, or edit link)',{timeout:120000},async t=>{
  if(process.env.RENDERED_COPY_BROWSER_QA!=='1')return t.skip('RENDERED_COPY_BROWSER_QA=1 enables viewer browser QA');
  const state=mkdtempSync(join(tmpdir(),'viewer-share-access-'));
  const session='viewer-share-access-'+process.pid;
  const chrome=process.env.AGENT_BROWSER_EXECUTABLE_PATH||(process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':'/usr/bin/google-chrome');
  const run=async(...args)=>{
    try{return(await exec('agent-browser',['--session',session,'--executable-path',chrome,...args],{timeout:30000,env:{...process.env,AGENT_BROWSER_IDLE_TIMEOUT_MS:'120000'}})).stdout;}
    catch(err){throw Error(`Browser command failed (${args[0]}): ${err.stderr||err.message}`);}
  };
  const evaluate=async code=>{const response=JSON.parse(await run('--json','eval',code));assert.equal(response.success,true);return response.data.result;};
  const setCookie=async(base,cookie)=>{
    const idx=cookie.indexOf('=');
    await run('cookies','set',cookie.slice(0,idx),cookie.slice(idx+1),'--url',base,'--httpOnly','--sameSite','Lax');
  };
  const openAndReadShareNote=async url=>{
    await run('open',url);
    await run('wait','#shareBtn:not([hidden])');
    await run('click','#shareBtn');
    await run('wait','#shareAccessNote:not([hidden])');
    return evaluate('document.getElementById("shareAccessNote").textContent');
  };
  let app;
  try{
    const port=await freePort();
    app=await startWorker(state,{OWNER_EMAIL:'owner@example.com',APP_ORIGIN:`http://127.0.0.1:${port}`,TEST_MAIL_TRANSPORT:'loopback'},{port});
    const call=async(path,{body,cookie,method=body===undefined?'GET':'POST'}={})=>{
      const res=await fetch(app.base+path,{method,headers:{Origin:app.base,'Content-Type':'application/json',...(cookie?{Cookie:cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});
      return{status:res.status,data:await res.json(),cookie:res.headers.getSetCookie?.()[0]?.split(';')[0]??''};
    };
    const login=async email=>{
      const r=await call('/api/auth/request',{body:{email}});assert.equal(r.status,200);
      const v=await call('/api/auth/verify',{body:{token:new URL(r.data.loginUrl).hash.slice(7)}});assert.equal(v.status,200);
      return{cookie:v.cookie,user:v.data.user};
    };
    const owner=await login('owner@example.com');
    const invited=await call('/api/invitations',{cookie:owner.cookie,body:{email:'editor@example.com'}});assert.equal(invited.status,200);
    const editorV=await call('/api/auth/verify',{body:{token:new URL(invited.data.loginUrl).hash.slice(7)}});assert.equal(editorV.status,200);
    const editor={cookie:editorV.cookie,user:editorV.data.user};

    const created=await call('/api/artifacts',{cookie:editor.cookie,body:{title:'Access note fixture',ttlSeconds:null,files:{'index.html':Buffer.from('<!doctype html><h1>Access</h1>').toString('base64')}}});assert.equal(created.status,201);
    const id=created.data.id;
    const editLink=(await call('/api/artifacts/'+id+'/edit-link',{method:'POST',cookie:editor.cookie})).data.editUrl;

    // 1. Anonymous edit link.
    assert.equal(await openAndReadShareNote(editLink),'You can edit via this edit link.');

    // 2. Artifact owner on plain link.
    await setCookie(app.base,editor.cookie);
    assert.equal(await openAndReadShareNote(`${app.base}/v/${id}`),'You can edit as the artifact owner.');

    // 3. Instance owner on another user's artifact.
    await setCookie(app.base,owner.cookie);
    assert.equal(await openAndReadShareNote(`${app.base}/v/${id}`),'You can edit as the instance owner.');

    // 4. Named editor on owner's artifact.
    const ownerArt=await call('/api/artifacts',{cookie:owner.cookie,body:{title:'Shared fixture',ttlSeconds:null,files:{'index.html':Buffer.from('<!doctype html><h1>Shared</h1>').toString('base64')}}});assert.equal(ownerArt.status,201);
    const sharedId=ownerArt.data.id;
    const sharedEditLink=(await call('/api/artifacts/'+sharedId+'/edit-link',{method:'POST',cookie:owner.cookie})).data.editUrl;
    assert.equal((await call('/api/artifacts/'+sharedId+'/sharing',{method:'PUT',cookie:owner.cookie,body:{userId:editor.user.id,permission:'write'}})).status,200);
    await setCookie(app.base,editor.cookie);
    assert.equal(await openAndReadShareNote(`${app.base}/v/${sharedId}`),'You can edit as a named editor.');

    // 5. Signed-in named reader opening an edit link sees "via this edit link only".
    assert.equal((await call('/api/artifacts/'+sharedId+'/sharing',{method:'PUT',cookie:owner.cookie,body:{userId:editor.user.id,permission:'read'}})).status,200);
    await run('open',sharedEditLink);
    await run('wait','#shareBtn:not([hidden])');
    await run('click','#shareBtn');
    await run('wait','--fn','document.getElementById("shareAccessNote")?.textContent?.includes("edit link only")');
    assert.equal(await evaluate('document.getElementById("shareAccessNote").textContent'),'You can edit via this edit link only (your signed-in account does not have write access).');
  }finally{
    try{await run('close');}catch{/* preserve original failure */}
    app?.stop();rmSync(state,{recursive:true,force:true});
  }
});

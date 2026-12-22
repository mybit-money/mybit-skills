import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ordered, selection, dispatch, modes } from './schedule.mjs';
import { startRun, consent } from './runs.mjs';
import { contextUsage } from './context.mjs';
import { statistics } from './review.mjs';

const cli = data => JSON.parse(execFileSync(process.execPath,
  [fileURLToPath(new URL('./operation.mjs', import.meta.url))], { input: JSON.stringify(data) }));
const roles = ['tests','performance','spec','correctness','security','standards','lean'];

test('B1: fill released slots, preserve plan and skip reasons', () => {
  const times = Object.fromEntries(roles.map((r,i) => [r,[407,458,472,746,1142,224,193][i]]));
  const slots = [0,0,0,0];
  const queue = ordered(['performance', ...roles]);
  for (const role of queue) {
    slots.sort((a,b) => a-b);
    slots[0] += times[role];
  }
  assert.equal(Math.max(...slots),1142);
  assert.deepEqual(queue.slice(0,3),['security','correctness','spec']);
  const input = { applicable: roles, previous: { baseChanged:false, ancestor:true, reliable:true },
    authorization:true, findings:[{open:true, disposition:'required', id:'SEC-1', directions:['security']}] };
  const result = selection(input);
  assert.deepEqual(result.queue,['security']);
  assert.deepEqual(result.decisions.find(x=>x.role==='security').trigger_reason,['required:SEC-1','authorization']);
  assert.equal(result.decisions.find(x=>x.role==='lean').selected,false);
  assert.equal(selection({...input,previous:{baseChanged:true}}).queue.length,7);
});

test('flags reject non-booleans and allow explicit false', () => {
  assert.throws(()=>modes({}, { early_validator:'false' }));
  assert.throws(()=>modes({}, { early_validator:null }));
  assert.equal(modes({experiments:{early_validator:true}}, {early_validator:false}).early_validator,false);
});

for (const limit of [1,2,4]) for (const parallel_reviewer of [false,true])
  for (const early_validator of [false,true]) test(JSON.stringify({limit,parallel_reviewer,early_validator}), () => {
    const input={queue:roles, limit, experiments:{parallel_reviewer,early_validator}};
    assert.deepEqual(dispatch(input).jobs,ordered(roles).slice(0,limit));
    const partial={...input, reports:['spec','tests'], running:['security']};
    assert.ok(!dispatch(partial).jobs.includes('prevalidate'));
    const early=dispatch({...partial,substantive:['tests']}).jobs;
    assert.equal(early.includes('prevalidate'),early_validator && limit>1);
    assert.ok(early.length<limit);
    const complete={...input,reports:roles};
    const jobs=dispatch(complete).jobs;
    assert.deepEqual(jobs,parallel_reviewer && limit>1 ? ['validate','prepare']:['validate']);
    if(jobs.length===2) for(const [a,b] of [jobs,jobs.toReversed()])
      assert.equal(dispatch({...complete,done:[a],running:[b]}).status,'WAIT');
    const ready={...complete,done:jobs};
    assert.deepEqual(dispatch(ready).jobs,['assemble:0']);
    assert.deepEqual(dispatch({...ready,late:true}).jobs,['revalidate:0']);
    assert.equal(dispatch({...ready,reviewedRevision:0}).status,'READY');
    assert.equal(dispatch({...ready,blocked:['spec']}).status,'BLOCKED');
  });

test('context uses cumulative identities, ignores repeated snapshot after compaction',()=>{
  const line=(n,size)=>JSON.stringify({timestamp:new Date(100).toISOString(),type:'event_msg',
    payload:{type:'token_count',info:{total_token_usage:{total_tokens:n},last_token_usage:{total_tokens:size}}}});
  const sample={start:0,end:200,tokens:{totalTokens:300},total:{totalTokens:350}};
  const lines=[line(50,5),line(150,100),line(350,200),line(350,12),
    JSON.stringify({timestamp:new Date(110).toISOString(),type:'compacted'})];
  assert.deepEqual(contextUsage(sample,lines),{observed_calls:2,model_calls:2,
    peak_context:200,average_context:150,context_compactions:1});
  assert.equal(contextUsage(sample,lines.slice(0,2)).model_calls,null);
});

test('critical path, late original, B2 return and no double billing',()=>{
  const rows=[[0,8,[]],[0,5,[]],[5,11,['1']],[11,391,['2','0']],[391,615,['3']]]
    .map(([start,end,dependencies],i)=>({round:2,turn:String(i),dependencies,start,end,
      role:roles[i],phase:['check','check','check','revalidate','reassemble'][i],
      tokens:{inputTokens:1000,cachedInputTokens:800,outputTokens:100,totalTokens:1100}}));
  const maps=[{round:2,findings:[]},{round:2,findings:[
    {key:'one',primary:'REV',verdict:'confirmed',disposition:'required'},
    {key:'two',duplicateOf:'one',verdict:'duplicate'}]}];
  const b=statistics([],rows,[],{},[],{maps}).breakdown[2];
  assert.deepEqual(b.critical_path.turns,['1','2','3','4']);
  assert.equal(b.checks.elapsedMs,11);
  assert.equal(b.checks.agentMs,19);
  assert.equal(b.late_findings.length,1);
  assert.equal(b.revalidation_cost.unionMs,604);
  assert.equal(b.total.uncached_input,1000);
  assert.equal(b.total.cost,null);
  assert.equal(statistics([],rows.map(r=>({...r,dependencies:null}))).breakdown[2].critical_path,null);
});

test('resume flags and consent without metrics, no remote access', t=>{
  const root=mkdtempSync(join(tmpdir(),'bb-v3-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config={metrics:{enabled:false},archive:{enabled:true,repo:root},artifacts:{enabled:true}};
  const manifest=startRun(root,{config,thread:'thr_test',change:'demo',run:42,overrides:{parallel_reviewer:true}});
  const data={manifest,run:42,reference:'msg-1'};
  assert.equal(consent(data).allowed,false);
  assert.equal(cli({action:'reserve',manifest,config,round:{run:42}}).publication,'PENDING');
  assert.equal(consent({...data,decision:'granted'}).allowed,true);
  assert.throws(()=>consent({...data,repo:join(root,'other')}));
  assert.throws(()=>consent({...data,run:43}));
  assert.deepEqual(cli({action:'schedule',manifest,limit:2,queue:['tests'],reports:['tests']}).jobs,['validate','prepare']);
  for(const decision of ['blocked','denied','revoked','closed'])
    assert.equal(consent({...data,decision}).allowed,false);
  assert.throws(()=>consent({...data,decision:'granted'}));
  assert.equal(JSON.parse(readFileSync(manifest)).registry.decision,'closed');
});

test('consent gates real 13 + 4 reservations on a disposable bare registry', t => {
  const repo = mkdtempSync(join(tmpdir(), 'bb-v3-ids-'));
  t.after(() => rmSync(repo, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', args, {cwd:repo, encoding:'utf8'}).trim();
  git('init','--bare','-q');
  git('config','user.name','Local test');
  git('config','user.email','local@example.invalid');
  const config = {archive:{enabled:true,repo},artifacts:{enabled:true}};
  const manifest = startRun(repo,{config,thread:'thr_test',change:'demo',run:42});
  const data = {manifest,run:42,reference:'msg-1'};
  const reserve = (round,n) => cli({action:'reserve',config,manifest,round:{
    run:42,stage:'one',round,findings:Array.from({length:n},(_,i)=>({
      key: 'r'+round+'-'+i,primary:'CORR',verdict:'confirmed'
    }))
  }});
  consent({...data,decision:'granted'});
  assert.equal(Object.keys(reserve(1,13).ids).length,13);
  const old = git('rev-parse','refs/heads/data');
  for(const decision of ['blocked','denied','revoked']) {
    consent({...data,decision});
    assert.equal(reserve(2,4).publication,'PENDING');
    assert.equal(git('rev-parse','refs/heads/data'),old);
  }
  consent({...data,decision:'granted',reference:'msg-2'});
  const result = reserve(2,4);
  assert.equal(Object.keys(result.ids).length,4);
  assert.equal(reserve(2,4).commit,result.commit);
  assert.equal(git('ls-tree','-r','--name-only','data'),'state/counters.json');
});

test('head change cancels pending assembly and stale reports',()=>{
  const state={limit:2,queue:['tests'],reports:['tests'],versions:{pr:'a/b'},current:{pr:'a/c'},
    done:['validate'],reviewedRevision:0};
  assert.equal(dispatch(state).status,'REPLAN');
  assert.equal(dispatch({...state,current:state.versions,blocked:['tests']}).status,'BLOCKED');
});

test('weighted context and separate failed attempts with unknown coverage',()=>{
  const turns=[1,3].map((model_calls,i)=>({round:1,start:i,end:i+1,role:'spec',phase:'check',
    turn:String(i),dependencies:[],model_calls,average_context:100+100*i,peak_context:200,
    status:i?'completed':'failed',wait_reason:'slot',queue_wait_ms:i}));
  const get=()=>statistics([],turns).breakdown[1];
  assert.equal(get().total.average_context,175);
  assert.equal(get().failed.attempts,1);
  assert.equal(get().waits.slot,1);
  turns[0].model_calls=null;
  assert.equal(get().total.average_context,null);
  assert.equal(get().total.contextCoverage,1);
});

test('full B1 replay through dispatcher, early handoff and late finding', () => {
  const times = { security:1142, correctness:746, performance:458, tests:407,
    spec:472, standards:224, lean:193, prepare:100, prevalidate:220, validate:320,
    'assemble:0':50, 'revalidate:0':90, 'assemble:1':60 };
  for (const parallel_reviewer of [false,true]) for (const early_validator of [false,true]) {
    const state = {limit:4,queue:ordered(['performance',...roles]),reports:[],done:[],
      substantive:['spec'],experiments:{parallel_reviewer,early_validator}};
    const active = new Map(), started = new Map();
    let now = 0, status;
    for (let step=0; step<25; step++) {
      const result = dispatch({...state,running:[...active.keys()]});
      status = result.status;
      if (status === 'READY') break;
      for (const job of result.jobs) {
        assert.ok(!started.has(job));
        started.set(job,now);
        active.set(job,now+times[job]);
      }
      assert.ok(active.size && active.size <= 4);
      const [job,end] = [...active].sort((a,b)=>a[1]-b[1])[0];
      now = end;
      active.delete(job);
      if (roles.includes(job)) state.reports.push(job);
      else state.done.push(job);
      if (job === 'assemble:0') state.late=true;
      if (job === 'revalidate:0') Object.assign(state,{late:false,revision:1});
      if (job === 'assemble:1') state.reviewedRevision=1;
    }
    assert.equal(status,'READY');
    assert.equal(started.get('validate'),1142);
    assert.equal(started.has('prevalidate'),early_validator);
    assert.equal(started.has('prepare'),parallel_reviewer);
    assert.ok(started.get('assemble:1') > started.get('revalidate:0'));
  }
});

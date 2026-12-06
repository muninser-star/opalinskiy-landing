const {test}=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../platform.cjs'),'utf8');
function fixture(action,{wrongOwner=false,existing=false}={}){
 const calls=[],output=[],writes=[],secret='synthetic-server-master-32-characters',cfg={ASR_WORKER_SECRET:secret},proof={id:'synthetic-id',attempt:'synthetic-attempt',token:'synthetic-proof'};
 const fn={id:'d4ebthmteouf5hgcq5bl',name:wrongOwner?'unrelated':'recording-asr-worker',folderId:'b1gmmoos9tnh5cv26ksc',labels:{component:'recording-asr'}};
 const target={functionId:fn.id,functionTag:'recording-acceptance-410',serviceAccountId:'ajes920kcno3pdvfecgi'};
 const timer={id:'synthetic-trigger',name:'recording-asr-acceptance-410',labels:{component:'recording-asr','managed-by':'codex'},rule:{timer:{payload:JSON.stringify(proof),invokeFunctionWithRetry:target}}};
 const mockFs={readFileSync:p=>JSON.stringify(p.endsWith('private-worker-config.json')?cfg:proof),writeFileSync:(p,s)=>writes.push({p,s})};
 const sandbox={module:{exports:{}},__dirname:path.join(__dirname,'..'),process:{argv:['node','platform.cjs',action]},AbortSignal,Buffer,setTimeout,console:{log:s=>output.push(s)},require:n=>n==='node:fs'?mockFs:n==='node:child_process'?{execFileSync:()=> 'synthetic-iam-token'}:require(n)};
 sandbox.fetch=async(url,o={})=>{
  calls.push({url,...o});let j;
  if(url.endsWith('/functions/'+fn.id))j=fn;
  else if(url.includes('/functions?'))j={functions:[fn,{id:'payment-preserved'}]};
  else if(url.includes('/versions?'))j={versions:[{status:'ACTIVE',tags:['recording-acceptance-410']}]};
  else if(url.includes('/triggers?'))j={triggers:existing?[timer]:[]};
  else if(url.endsWith('/triggers')&&o.method==='POST')j={id:'operation',metadata:{triggerId:'new-trigger'}};
  else throw Error('unexpected_route');
  return {ok:true,status:200,json:async()=>j};
 };
 vm.runInNewContext(source,sandbox);return {run:()=>sandbox.module.exports.main(),calls,output,writes,secret};
}
test('platform refuses wrong function ownership before any mutation',async()=>{
 const f=fixture('timer-acceptance',{wrongOwner:true});await assert.rejects(f.run(),/OWNERSHIP/);assert.equal(f.calls.length,1);
});
test('timer creation is pinned, single invocation, scoped SA and excludes config from output',async()=>{
 const f=fixture('timer-acceptance');await f.run();const posts=f.calls.filter(c=>c.method==='POST');assert.equal(posts.length,1);
 const b=JSON.parse(posts[0].body);assert.equal(b.folderId,'b1gmmoos9tnh5cv26ksc');assert.equal(b.rule.timer.cronExpression,'0/5 * ? * * *');
 assert.deepEqual(b.rule.timer.invokeFunction,{functionId:'d4ebthmteouf5hgcq5bl',functionTag:'recording-acceptance-410',serviceAccountId:'ajes920kcno3pdvfecgi'});
 assert.equal(b.rule.timer.invokeFunctionWithRetry,undefined);assert.equal(b.rule.timer.invokeFunction.retrySettings,undefined);
 assert.doesNotMatch(f.output.join(''),/synthetic-proof|synthetic-iam-token|synthetic-server-master/);assert.ok(f.writes.every(w=>!w.s.includes('synthetic-proof')));
});
test('canonicalized existing no-retry timer is reused without POST or duplicate resource',async()=>{
 const f=fixture('timer-acceptance',{existing:true});await f.run();assert.equal(f.calls.filter(c=>c.method==='POST').length,0);assert.match(f.output.join(''),/reused/);
 const {target,noRetry}=require('../platform.cjs');assert.equal(target({rule:{timer:{invokeFunctionWithRetry:{functionId:'test'}}}}).functionId,'test');
 assert.equal(noRetry({rule:{timer:{invokeFunctionWithRetry:{retrySettings:{retryAttempts:'1'}}}}}),false);
});

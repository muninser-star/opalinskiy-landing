'use strict';
// Operates only this task's function, version tags and two narrowly named timers.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{execFileSync}=require('node:child_process');
const FOLDER='b1gmmoos9tnh5cv26ksc',FN='d4ebthmteouf5hgcq5bl',SA='ajes920kcno3pdvfecgi';
const FAPI='https://serverless-functions.api.cloud.yandex.net/functions/v1',TAPI='https://serverless-triggers.api.cloud.yandex.net/triggers/v1';
const LOCAL=path.resolve(__dirname,'../../../..'),PROD='recording-production',ACCEPT='recording-acceptance-410';
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const target=t=>t.rule?.timer?.invokeFunction||t.rule?.timer?.invokeFunctionWithRetry;
const noRetry=t=>!t.rule?.timer?.invokeFunctionWithRetry?.retrySettings||Object.keys(t.rule.timer.invokeFunctionWithRetry.retrySettings).length===0;
async function main(){
 const action=process.argv[2];
 if(!['status','deploy-acceptance','deploy-production','deploy-diagnostic','close-diagnostic-tag','private','timer-acceptance','timer-production','delete-acceptance','idle-probe','pause-production','resume-production'].includes(action))throw Error('ACTION_INVALID');
 const token=execFileSync('C:/Users/Денис/yandex-cloud/bin/yc.exe',['--config','C:/Users/Денис/.config/yandex-cloud/config.yaml','--retry','0','iam','create-token'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000}).trim();
 const call=async(url,method='GET',body)=>{
  const r=await fetch(url,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!r.ok){await r.arrayBuffer();throw Error('HTTP_'+r.status);}const j=await r.json();if(j.error)throw Error('OP_'+j.error.code);return j;
 };
 const fn=await call(FAPI+'/functions/'+FN);
 if(fn.folderId!==FOLDER||fn.name!=='recording-asr-worker'||fn.labels?.component!=='recording-asr')throw Error('OWNERSHIP');
 const others=async()=>JSON.stringify((await call(FAPI+'/functions?folderId='+FOLDER)).functions?.filter(f=>f.id!==FN));
 const before=await others();
 let versions=(await call(FAPI+'/versions?functionId='+FN)).versions||[];
 const allTimers=async()=>(await call(TAPI+'/triggers?folderId='+FOLDER)).triggers||[];
 const ownTimers=(await allTimers()).filter(t=>t.labels?.component==='recording-asr'&&t.labels?.['managed-by']==='codex');
 if(action==='status'){
  const acl=(await call(FAPI+'/functions/'+FN+':listAccessBindings')).accessBindings||[];
  console.log(JSON.stringify({function:FN,labels:fn.labels,versions:versions.map(v=>({id:v.id,status:v.status,tags:v.tags,runtime:v.runtime,timeout:v.executionTimeout,memory:v.resources?.memory,async:!!v.asyncInvocationConfig})),timers:ownTimers.map(t=>({id:t.id,name:t.name,status:t.status,labels:t.labels,cron:t.rule?.timer?.cronExpression,tag:target(t)?.functionTag,function:target(t)?.functionId,serviceAccount:target(t)?.serviceAccountId,noRetry:noRetry(t)})),public:acl.some(b=>b.subject?.id==='allUsers'),scopedInvoker:acl.some(b=>b.roleId==='functions.functionInvoker'&&b.subject?.id===SA)}));return;
 }
 if(action.startsWith('deploy-')){
  const acceptance=action==='deploy-acceptance',diagnostic=action==='deploy-diagnostic',phase=acceptance?'acceptance':diagnostic?'diagnostic':'production',tag=acceptance?ACCEPT:diagnostic?'recording-diagnostic-v51':PROD;
  if(!acceptance&&!diagnostic&&!process.argv.includes('--acceptance-confirmed'))throw Error('ACCEPTANCE_CONFIRMATION_REQUIRED');
  // Creating another version never moves the pinned production tag.
  if(acceptance&&!versions.some(v=>v.tags?.includes(PROD))){
   const stable=versions.find(v=>v.id==='d4e4aeqrljjjj9p4bdmm'&&v.status==='ACTIVE');if(!stable)throw Error('BASELINE_MISSING');
   await call(FAPI+'/versions/'+stable.id+':setTag','POST',{tag:PROD});
  }
  const config=JSON.parse(fs.readFileSync(path.join(LOCAL,'private-worker-config.json'),'utf8'));
  const environment=Object.fromEntries(['ASR_WORKER_SECRET','POLZA_API_KEY','CALLBACK_URL'].map(k=>[k,config[k]]));
  if(environment.CALLBACK_URL!=='https://cuhplpukqhdfutcymtmv.supabase.co/functions/v1/recording-transcribe?feature=asr-worker'||environment.ASR_WORKER_SECRET?.length<32||!environment.POLZA_API_KEY)throw Error('CONFIG_INVALID');
  let source=fs.readFileSync(path.join(__dirname,'index.js'),'utf8');
  if(diagnostic){const {buildDiagnostic,validateFixture}=require('./diagnostic-build.cjs');source=buildDiagnostic(source,validateFixture(LOCAL));}
  if(acceptance){
   source=source.replace("if(!validToken(payload,env.ASR_WORKER_SECRET))", "if(payload?.kind || !validToken(payload,env.ASR_WORKER_SECRET))");
   const marker='// Acceptance builds insert a static delay here; production has no delay hook.';
   if(!source.includes(marker))throw Error('ACCEPTANCE_MARKER');
   source=source.replace(marker,'await sleep(410000); // Isolated acceptance version only: static 410 seconds after exact claim.');
  }
  const dir=path.join(LOCAL,'worker-'+phase+'-build');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'index.js'),source);fs.copyFileSync(path.join(__dirname,'package.json'),path.join(dir,'package.json'));
  const archive=execFileSync('python',['-c',"import io,sys,zipfile,pathlib; b=io.BytesIO(); z=zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED); [(z.writestr(zipfile.ZipInfo(n,(1980,1,1,0,0,0)),(pathlib.Path(sys.argv[1])/n).read_bytes())) for n in ('index.js','package.json')]; z.close(); sys.stdout.buffer.write(b.getvalue())",dir],{stdio:['ignore','pipe','pipe']});
  const description='Recording v5 '+(acceptance?'acceptance410':phase)+' sha256:'+crypto.createHash('sha256').update(archive).digest('hex').slice(0,20);
  let version=versions.find(v=>v.description===description&&['ACTIVE','CREATING'].includes(v.status)&&Object.keys(v.environment||{}).length===3&&Object.entries(environment).every(([k,value])=>v.environment[k]===value));
  if(!version){
   const op=await call(FAPI+'/versions','POST',{functionId:FN,runtime:'nodejs22',entrypoint:'index.handler',resources:{memory:'536870912'},executionTimeout:'1200s',environment,content:archive.toString('base64'),concurrency:'1',description,logOptions:{folderId:FOLDER,minLevel:'WARN'}});
   const id=op.metadata?.functionVersionId||op.metadata?.versionId;
   fs.writeFileSync(path.join(LOCAL,'worker-'+phase+'-operation.json'),JSON.stringify({id:op.id,version:id,description}));
   if(!id)throw Error('CREATE_ACCEPTED_INSPECT_BEFORE_RETRY');
   version={id,status:'CREATING'};
  }
  for(let n=0;version.status==='CREATING'&&n<24;n++){version=await call(FAPI+'/versions/'+version.id);if(version.status==='ACTIVE')break;if(version.status!=='CREATING')throw Error('VERSION_FAILED');await pause(2500);}
  if(version?.status!=='ACTIVE'||version.executionTimeout!=='1200s'||version.resources?.memory!=='536870912'||version.asyncInvocationConfig||version.serviceAccountId)throw Error('VERSION_SETTINGS');
  await call(FAPI+'/versions/'+version.id+':setTag','POST',{tag});
  const metadata={id:version.id,tag,status:version.status,timeout:version.executionTimeout,memory:version.resources.memory,sourceSha:crypto.createHash('sha256').update(source).digest('hex')};
  fs.writeFileSync(path.join(LOCAL,'worker-'+phase+'-version.json'),JSON.stringify(metadata));console.log(JSON.stringify(metadata));
 }else if(action==='close-diagnostic-tag'){
  const m=JSON.parse(fs.readFileSync(path.join(LOCAL,'worker-diagnostic-version.json'),'utf8'));
  const v=await call(FAPI+'/versions/'+m.id);
  if(m.id!=='d4et7p7o8vmfjgot6jgo'||m.tag!=='recording-diagnostic-v51'||v.functionId!==FN||v.tags?.includes(PROD))throw Error('DIAGNOSTIC_OWNERSHIP');
  if(v.tags?.includes(m.tag))await call(FAPI+'/versions/'+v.id+':removeTag','POST',{tag:m.tag});
  let closed=false;for(let n=0;n<12;n++){const actual=await call(FAPI+'/versions/'+v.id);if(!actual.tags?.includes(m.tag)){closed=true;break}await pause(1000)}
  if(!closed)throw Error('DIAGNOSTIC_TAG_NOT_CLOSED');
  console.log(JSON.stringify({version:v.id,removedTag:m.tag,confirmed:true,productionUnchanged:true}));
 }else if(action==='pause-production'||action==='resume-production'){
  const timer=ownTimers.find(t=>t.id==='a1sa36le8dh2833frpv2'&&t.name==='recording-asr-production');
  if(!timer||target(timer)?.functionId!==FN||target(timer)?.functionTag!==PROD||target(timer)?.serviceAccountId!==SA)throw Error('TIMER_OWNERSHIP');
  const desired=action==='pause-production'?'PAUSED':'ACTIVE';
  if(timer.status!==desired)await call(TAPI+'/triggers/'+timer.id+(desired==='PAUSED'?':pause':':resume'),'POST');
  let actual;for(let n=0;n<24;n++){actual=await call(TAPI+'/triggers/'+timer.id);if(actual.status===desired)break;await pause(1000);}
  if(actual?.status!==desired)throw Error('TIMER_STATE_NOT_CONFIRMED');
  console.log(JSON.stringify({id:timer.id,status:actual.status,tag:target(actual)?.functionTag,confirmed:true}));
 }else if(action==='idle-probe'){
  if(!process.argv.includes('--empty-queue-confirmed')&&!process.argv.includes('--paused-no-queued-confirmed'))throw Error('EMPTY_QUEUE_CONFIRMATION_REQUIRED');
  const phase=process.argv.includes('--mode=timer')?'timer_empty_rpc':'paused_auth_network_baseline';
  const cfg=JSON.parse(fs.readFileSync(path.join(LOCAL,'private-worker-config.json'),'utf8'));
  const payload={kind:'recording-asr-tick-v1',token:crypto.createHmac('sha256',cfg.ASR_WORKER_SECRET).update('asr-worker:tick:v1').digest('base64url')};
  const start=Date.now();
  const r=await fetch('https://functions.yandexcloud.net/'+FN+'?tag='+PROD,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(15000)});
  const result=await r.json().catch(()=>({}));
  if(r.status!==200||result.code!=='idle'||!Number.isFinite(result.durationMs))throw Error('IDLE_NOT_CONFIRMED');
  const metadata={kind:'authenticated HTTPS invocation of pinned production idle code, not Timer latency',phase,wallMs:Date.now()-start,workerMs:result.durationMs,http:r.status,code:result.code,at:new Date().toISOString()};
  fs.writeFileSync(path.join(LOCAL,'worker-idle-probe-'+phase+'.json'),JSON.stringify(metadata));console.log(JSON.stringify(metadata));
 }else if(action==='private'){
  if(!process.argv.includes('--paused-no-active-confirmed'))throw Error('PAUSED_CONFIRMATION_REQUIRED');
  let acl=(await call(FAPI+'/functions/'+FN+':listAccessBindings')).accessBindings||[];
  if(!acl.some(b=>b.roleId==='functions.functionInvoker'&&b.subject?.id===SA&&b.subject?.type==='serviceAccount'))throw Error('SCOPED_ROLE_MISSING');
  const own=acl.find(b=>b.roleId==='functions.functionInvoker'&&b.subject?.id==='allUsers');
  if(own)await call(FAPI+'/functions/'+FN+':updateAccessBindings','POST',{accessBindingDeltas:[{action:'REMOVE',accessBinding:own}]});
  for(let n=0;n<12;n++){
   acl=(await call(FAPI+'/functions/'+FN+':listAccessBindings')).accessBindings||[];
   if(!acl.some(b=>b.subject?.id==='allUsers'))break;await pause(1000);
  }
  if(acl.some(b=>b.subject?.id==='allUsers'))throw Error('PUBLIC_STILL_ENABLED');
  const smoke=await fetch('https://functions.yandexcloud.net/'+FN,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(15000)});const smokeBody=await smoke.json().catch(()=>({}));
  if(smoke.status!==403)throw Error('PRIVATE_SMOKE_'+smoke.status);
  if(smokeBody.code==='forbidden')throw Error('PRIVATE_PLATFORM_NOT_CONFIRMED');
  console.log(JSON.stringify({private:true,public_http:smoke.status,function:FN,sa:SA}));
 }else if(action==='delete-acceptance'){
  for(const t of ownTimers.filter(t=>t.name==='recording-asr-acceptance-410')){
   if(target(t)?.functionId!==FN)throw Error('TIMER_OWNERSHIP');await call(TAPI+'/triggers/'+t.id,'DELETE');
   let removed=false;for(let n=0;n<12;n++){if(!(await allTimers()).some(x=>x.id===t.id)){removed=true;break;}await pause(1000);}
   if(!removed)throw Error('TIMER_DELETE_NOT_CONFIRMED');console.log(JSON.stringify({deleted:t.id,confirmed:true}));
  }
 }else{
  const acceptance=action==='timer-acceptance',tag=acceptance?ACCEPT:PROD,name=acceptance?'recording-asr-acceptance-410':'recording-asr-production';
  versions=(await call(FAPI+'/versions?functionId='+FN)).versions||[];if(!versions.some(v=>v.status==='ACTIVE'&&v.tags?.includes(tag)))throw Error('TAG_NOT_READY');
  const cfg=JSON.parse(fs.readFileSync(path.join(LOCAL,'private-worker-config.json'),'utf8'));
  let payload;if(acceptance){payload=JSON.parse(fs.readFileSync(path.join(LOCAL,'private-worker-acceptance.json'),'utf8'));if(Object.keys(payload).sort().join(',')!=='attempt,id,token')throw Error('ACCEPTANCE_CONFIG');}
  else payload={kind:'recording-asr-tick-v1',token:crypto.createHmac('sha256',cfg.ASR_WORKER_SECRET).update('asr-worker:tick:v1').digest('base64url')};
  const existing=ownTimers.find(t=>t.name===name);
  if(existing){if(target(existing)?.functionTag!==tag||target(existing)?.functionId!==FN||target(existing)?.serviceAccountId!==SA||existing.rule.timer.payload!==JSON.stringify(payload)||!noRetry(existing))throw Error('TIMER_CONFLICT');console.log(JSON.stringify({id:existing.id,name,reused:true}));}
  else{
   if((await allTimers()).some(t=>t.name===name))throw Error('TIMER_NAME_CONFLICT');
   const op=await call(TAPI+'/triggers','POST',{folderId:FOLDER,name,description:acceptance?'Isolated exact synthetic claim, static410s acceptance; remove after QA':'Whole-file ASR queue, one bounded claim every five minutes',labels:{component:'recording-asr','managed-by':'codex'},rule:{timer:{cronExpression:'0/5 * ? * * *',payload:JSON.stringify(payload),invokeFunction:{functionId:FN,functionTag:tag,serviceAccountId:SA}}}});
   const metadata={operation:op.id,id:op.metadata?.triggerId,name,tag};fs.writeFileSync(path.join(LOCAL,name+'-operation.json'),JSON.stringify(metadata));console.log(JSON.stringify(metadata));
  }
 }
 if(before!==await others())throw Error('OTHER_FUNCTION_CHANGED');
}
if(require.main===module)main().catch(e=>{console.log(JSON.stringify({ok:false,reason:/^(HTTP_|OP_|PRIVATE_SMOKE_)/.test(e.message)||/^[A-Z_]+$/.test(e.message)?e.message:e.name}));process.exitCode=1;});
module.exports={main,target,noRetry};

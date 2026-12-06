'use strict';
// One private operator request. Never prints provider bodies, source URL or credentials.
const fs=require('node:fs'),path=require('node:path'),https=require('node:https'),{execFileSync}=require('node:child_process');
const {validateFixture}=require('./diagnostic-build.cjs');
async function main(){
 if(!process.argv.includes('--root-green'))throw Error('ROOT_GREEN_REQUIRED');
 const local=path.resolve(__dirname,'../../../..'),cfg=validateFixture(local);
 const meta=JSON.parse(fs.readFileSync(path.join(local,'worker-diagnostic-version.json'),'utf8'));
 if(meta.tag!=='recording-diagnostic-v51')throw Error('DIAGNOSTIC_TAG');
 const token=execFileSync('C:/Users/Денис/yandex-cloud/bin/yc.exe',['--config','C:/Users/Денис/.config/yandex-cloud/config.yaml','--retry','0','iam','create-token'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20000}).trim();
 const version=await fetch('https://serverless-functions.api.cloud.yandex.net/functions/v1/versions/'+encodeURIComponent(meta.id),{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(20000)});
 if(!version.ok)throw Error('VERSION_READ');const v=await version.json();
 if(v.functionId!=='d4ebthmteouf5hgcq5bl'||v.status!=='ACTIVE'||!v.tags?.includes(meta.tag))throw Error('DIAGNOSTIC_VERSION');
 const body=JSON.stringify({id:cfg.id,attempt:cfg.attempt,token:cfg.token});
 const at=new Date().toISOString();
 const result=await new Promise((resolve,reject)=>{
  let done=false;const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);error?reject(Error(error)):resolve(value)};
  const req=https.request('https://functions.yandexcloud.net/d4ebthmteouf5hgcq5bl?tag=recording-diagnostic-v51',{method:'POST',agent:false,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}},res=>{
   let size=0;const chunks=[];
   res.on('data',chunk=>{size+=chunk.length;if(size>32768){res.destroy();req.destroy();finish('PRIVATE_RESPONSE_LIMIT');}else chunks.push(chunk)});
   res.on('error',()=>finish('OPERATOR_UNKNOWN'));res.on('aborted',()=>finish('OPERATOR_UNKNOWN'));
   res.on('end',()=>finish(null,{http:res.statusCode,body:Buffer.concat(chunks).toString('utf8')}));
  });
  const timer=setTimeout(()=>{req.destroy();finish('OPERATOR_TIMEOUT_UNKNOWN')},120000);
  req.on('error',()=>finish('OPERATOR_UNKNOWN'));req.end(body);
 });
 fs.writeFileSync(path.join(local,'worker-diagnostic-response-private.json'),JSON.stringify({at,id:cfg.id,attempt:cfg.attempt,version:meta.id,...result}));
 let parsed={};try{parsed=JSON.parse(result.body)}catch{}
 const diagnostic=parsed.privateDiagnostic||{};
 console.log(JSON.stringify({http:result.http,id:cfg.id,version:meta.id,code:/^[a-z0-9_]+$/.test(parsed.code||'')?parsed.code:'unclassified',providerHttpStatus:Number.isInteger(diagnostic.httpStatus)?diagnostic.httpStatus:null,privateBodyBytes:typeof diagnostic.errorBodyBase64==='string'?Buffer.from(diagnostic.errorBodyBase64,'base64').length:0,truncated:diagnostic.truncated===true,privateFile:'worker-diagnostic-response-private.json',at}));
}
if(require.main===module)main().catch(e=>{console.log(JSON.stringify({ok:false,reason:/^[A-Z_]+$/.test(e.message)?e.message:e.name}));process.exitCode=1;});
module.exports={main};

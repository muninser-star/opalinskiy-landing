'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto');
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function validateFixture(local){
 const cfg=JSON.parse(fs.readFileSync(path.join(local,'private-worker-diagnostic.json'),'utf8'));
 if(!UUID.test(cfg.id)||!UUID.test(cfg.attempt)||!/^[A-Za-z0-9_-]{43}$/.test(cfg.token)||!/^synthetic-[a-z0-9-]+\.m4a$/.test(cfg.sourceFile)||!/^[a-f0-9]{64}$/.test(cfg.sourceSha256))throw Error('DIAGNOSTIC_CONFIG');
 const bytes=fs.readFileSync(path.join(local,cfg.sourceFile));
 if(bytes.length>1024*1024||createHash('sha256').update(bytes).digest('hex')!==cfg.sourceSha256)throw Error('DIAGNOSTIC_SOURCE_HASH');
 return cfg;
}
function buildDiagnostic(source,{id,attempt}){
 if(!UUID.test(id)||!UUID.test(attempt))throw Error('DIAGNOSTIC_ID');
 const replace=(before,after)=>{if(source.split(before).length!==2)throw Error('DIAGNOSTIC_SOURCE_CHANGED');source=source.replace(before,after);};
 replace('if(!validToken(payload,env.ASR_WORKER_SECRET))',`if(!http || payload?.kind || payload?.id!==${JSON.stringify(id)} || payload?.attempt!==${JSON.stringify(attempt)} || !validToken(payload,env.ASR_WORKER_SECRET))`);
 replace('if(status!==200){res.destroy();finish(null,{status,body:null});return;}',`if(status!==200){
          let bytes=0,truncated=false;const chunks=[];
          const done=()=>finish(null,{status,body:null,diagnostic:{httpStatus:status,errorBodyBase64:Buffer.concat(chunks).toString('base64'),truncated}});
          res.on('data',chunk=>{const part=chunk.subarray(0,Math.max(0,8192-bytes));chunks.push(part);bytes+=part.length;if(part.length<chunk.length){truncated=true;res.destroy();req.destroy();done();}});
          res.on('end',done);res.on('error',()=>{truncated=true;done();});res.on('aborted',()=>{truncated=true;done();});return;
        }`);
 replace('let raw,code;','let raw,code,privateDiagnostic;');
 replace('if(r.status!==200)code=providerError(r.status);',"privateDiagnostic={httpStatus:r.status,...(r.status!==200?r.diagnostic||{}:{})};\n        if(r.status!==200)code=providerError(r.status);");
 replace("await callback('fail',{code});log(code);return response(200,code);","await callback('fail',{code});log(code);return response(200,code,{privateDiagnostic});");
 replace("if(result?.status===200)return response(200,result.body?.status==='failed'?'result_rejected':'completed');","if(result?.status===200)return response(200,result.body?.status==='failed'?'result_rejected':'completed',{privateDiagnostic});");
 return source;
}
module.exports={buildDiagnostic,validateFixture};

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {persistVerifications} from './core/verificationWriter.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const etag = n => createHash('sha256').update(`etag-${n}`).digest('hex');
const observation = (status, checked_at, extra = {}) => ({v:7,status,checked_at,...extra});
const row = (n, status='ok', checked='2026-12-20T10:00:00.000Z', previous=null) => ({
  id:id(n),
  elig_signals:{v:4,source:{fetched_at:'2026-12-19T00:00:00.000Z'},...(previous?{verification:previous}:{})},
  elig_signals_etag:etag(n),
  status,
  verification:observation(status,checked),
});
const resultRows = (payload, outcome='saved') => payload.map(item=>({job_id:item.job_id,outcome}));

function rpcDb(handler) {
  const calls=[];
  return {
    calls,
    async rpc(name,args) {
      calls.push({name,args});
      return handler(name,args,calls.length);
    },
  };
}

test('a batch of 50 observations uses exactly one RPC request',async()=>{
  const db=rpcDb((_name,{p_updates})=>({data:resultRows(p_updates),error:null}));
  const rows=Array.from({length:50},(_,i)=>row(i+1));
  const result=await persistVerifications(db,rows);
  assert.equal(db.calls.length,1);
  assert.equal(db.calls[0].name,'persist_job_verifications');
  assert.equal(db.calls[0].args.p_updates.length,50);
  assert.equal(result.saved,50);assert.deepEqual(result.failedIds,[]);assert.equal(result.rpcCalls,1);
  assert.equal(result.failedBatches,0);
  assert.equal(db.calls[0].args.p_updates[0].expected_etag,etag(1));
  assert.equal(db.calls[0].args.p_updates[0].link_status,'ok');
  assert.equal(db.calls[0].args.p_updates[0].link_checked_at,db.calls[0].args.p_updates[0].verification.checked_at);
});

test('larger workloads are divided into RPC batches of at most 50',async()=>{
  const db=rpcDb((_name,{p_updates})=>({data:resultRows(p_updates),error:null}));
  const result=await persistVerifications(db,Array.from({length:120},(_,i)=>row(i+1)));
  assert.deepEqual(db.calls.map(call=>call.args.p_updates.length),[50,50,20]);
  assert.equal(result.saved,120);assert.equal(result.rpcCalls,3);
});

test('conflict on one row retries independently and merges against latest evidence',async()=>{
  const latestDead=observation('dead','2026-12-20T11:00:00.000Z',{evidence_url:'https://jobs.example/closed'});
  const db=rpcDb((_name,{p_updates},call)=>({data:call===1
    ? [
      {job_id:id(1),outcome:'saved'},
      {job_id:id(2),outcome:'conflict',current_etag:etag(22),current_verification:latestDead},
      {job_id:id(3),outcome:'saved'},
    ]
    : resultRows(p_updates),error:null}));
  const result=await persistVerifications(db,[row(1),row(2,'unknown','2026-12-20T12:00:00.000Z'),row(3)],{sleep:async()=>{}});
  assert.deepEqual(db.calls.map(call=>call.args.p_updates.map(update=>update.job_id)),[[id(1),id(2),id(3)],[id(2)]]);
  const retried=db.calls[1].args.p_updates[0];
  assert.equal(retried.expected_etag,etag(22));
  assert.equal(retried.verification.status,'unknown');
  assert.deepEqual(retried.verification.last_known,latestDead);
  assert.equal(retried.link_status,'unknown');
  assert.equal(result.saved,3);assert.deepEqual(result.failedIds,[]);assert.equal(result.conflictRetries,1);
});

test('an older observation cannot replace newer evidence returned on conflict',async()=>{
  const latest=observation('dead','2026-12-20T12:00:00.000Z',{provider:'employer'});
  const db=rpcDb((_name,{p_updates},call)=>({data:call===1
    ? [{job_id:id(4),outcome:'conflict',current_etag:etag(44),current_verification:latest}]
    : resultRows(p_updates),error:null}));
  const result=await persistVerifications(db,[row(4,'ok','2026-12-20T11:00:00.000Z')],{sleep:async()=>{}});
  const retry=db.calls[1].args.p_updates[0];
  assert.deepEqual(retry.verification,latest);
  assert.equal(retry.link_status,'dead');assert.equal(retry.link_checked_at,latest.checked_at);
  assert.equal(result.saved,1);
});

test('one not-found record does not fail other successful records',async()=>{
  const a=row(5),b=row(6);
  const db=rpcDb((_name,{p_updates})=>({data:[
    {job_id:a.id,outcome:'saved'},
    {job_id:b.id,outcome:'not_found'},
  ],error:null}));
  const result=await persistVerifications(db,[a,b]);
  assert.equal(result.saved,1);assert.deepEqual(result.failedIds,[b.id]);
});

test('unknown retry results preserve prior conclusive evidence and status',async()=>{
  const previous=observation('ok','2026-12-20T09:00:00.000Z',{provider:'employer'});
  const incoming=row(7,'unknown','2026-12-20T10:00:00.000Z',previous);
  const db=rpcDb((_name,{p_updates})=>({data:resultRows(p_updates),error:null}));
  await persistVerifications(db,[incoming]);
  const update=db.calls[0].args.p_updates[0];
  assert.equal(update.verification.status,'unknown');
  assert.deepEqual(update.verification.last_known,previous);
  assert.equal(update.link_status,'unknown');
  assert.equal(update.link_checked_at,'2026-12-20T10:00:00.000Z');
});

test('failed RPC batches retry and report all IDs if exhausted',async()=>{
  const db=rpcDb(()=>({data:null,error:{message:'temporary database failure'}}));
  const result=await persistVerifications(db,[row(8),row(9)],{attempts:2,sleep:async()=>{}});
  assert.equal(db.calls.length,2);assert.equal(result.saved,0);
  assert.deepEqual(result.failedIds,[id(8),id(9)]);assert.equal(result.failedBatches,1);
});

test('empty input performs no RPC request',async()=>{
  const db=rpcDb(()=>{throw new Error('must not be called');});
  const result=await persistVerifications(db,[]);
  assert.equal(db.calls.length,0);assert.equal(result.saved,0);assert.deepEqual(result.failedIds,[]);
  assert.equal(result.rpcCalls,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {fixtureId} from './test_support/hiringDb.js';
import {persistVerifications} from './core/verificationWriter.js';

const migration = await readFile(new URL('../supabase/migrations/20261221000000_batched_job_verification_writes.sql',import.meta.url),'utf8');
const at = '2026-12-21T08:00:00.000Z';
const observation = (status, checked_at=at, extra={}) => ({v:7,status,checked_at,...extra});

async function setup() {
  const db=new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table public.jobs (
      id uuid primary key,
      elig_signals jsonb,
      elig_signals_etag text generated always as (lpad(md5(coalesce(elig_signals::text,'null')),64,'0')) stored,
      link_status text,
      link_checked_at timestamptz
    );
  `);
  await db.exec(migration);
  for(let n=1;n<=55;n++) {
    await db.query('insert into public.jobs(id,elig_signals) values ($1,$2::jsonb)',[
      fixtureId(n),JSON.stringify({v:4,source:{fetched_at:'2026-12-20T00:00:00Z'},infer:{scope:'worldwide'},verification:observation('ok','2026-12-20T00:00:00Z')})
    ]);
  }
  return db;
}

async function expectedEtag(db,n) {
  return (await db.query('select elig_signals_etag from public.jobs where id=$1',[fixtureId(n)])).rows[0]?.elig_signals_etag;
}
function update(n,etag,status,ver=observation(status)) {
  return {job_id:fixtureId(n),expected_etag:etag,verification:ver,link_status:status,link_checked_at:ver.checked_at};
}
async function rpc(db,updates) {
  return (await db.query('select * from public.persist_job_verifications($1::jsonb)',[JSON.stringify(updates)])).rows;
}

test('RPC applies per-row CAS, returns conflicts independently, and preserves unrelated JSONB fields and verification semantics',async t=>{
  const db=await setup();t.after(()=>db.close());
  const ok=observation('ok',at,{identity:'exact',provider:'ats'});
  const dead=observation('dead',at,{reason:'Posting removed'});
  const lastKnown=observation('dead','2026-12-20T12:00:00Z',{provider:'employer'});
  const unknown=observation('unknown',at,{reason:'Cloudflare challenge',last_known:lastKnown});
  const initialEtag4=await expectedEtag(db,4);

  // Simulate another worker committing after this worker read its snapshot.
  await db.query(`update public.jobs set elig_signals=jsonb_set(elig_signals,'{infer}','{"scope":"latest"}'::jsonb,true) where id=$1`,[fixtureId(4)]);
  const latestEtag4=await expectedEtag(db,4);
  assert.notEqual(latestEtag4,initialEtag4);

  const rows=await rpc(db,[
    update(1,await expectedEtag(db,1),'ok',ok),
    update(2,await expectedEtag(db,2),'dead',dead),
    update(3,await expectedEtag(db,3),'unknown',unknown),
    update(4,initialEtag4,'unknown',observation('unknown',at)),
    update(5,await expectedEtag(db,5),'ok',observation('ok',at)),
    update(56,'a'.repeat(64),'ok',observation('ok',at)),
  ]);
  const byId=new Map(rows.map(r=>[r.job_id,r]));
  assert.equal(rows.length,6);
  assert.equal(byId.get(fixtureId(1)).outcome,'saved');
  assert.equal(byId.get(fixtureId(2)).outcome,'saved');
  assert.equal(byId.get(fixtureId(3)).outcome,'saved');
  assert.equal(byId.get(fixtureId(4)).outcome,'conflict');
  assert.equal(byId.get(fixtureId(4)).current_etag,latestEtag4);
  assert.deepEqual(byId.get(fixtureId(4)).current_verification,observation('ok','2026-12-20T00:00:00Z'));
  assert.equal(byId.get(fixtureId(5)).outcome,'saved','one conflict does not abort unrelated updates');
  assert.equal(byId.get(fixtureId(56)).outcome,'not_found');

  for(const [n,status,expected] of [[1,'ok',ok],[2,'dead',dead],[3,'unknown',unknown],[5,'ok',observation('ok',at)]]) {
    const stored=(await db.query('select elig_signals,link_status,link_checked_at from public.jobs where id=$1',[fixtureId(n)])).rows[0];
    assert.deepEqual(stored.elig_signals.verification,expected);
    assert.equal(stored.link_status,status);
    assert.equal(new Date(stored.link_checked_at).toISOString(),at);
    assert.equal(stored.elig_signals.source.fetched_at,'2026-12-20T00:00:00Z');
    assert.deepEqual(stored.elig_signals.infer,{scope:'worldwide'});
  }
  const conflictRow=(await db.query('select elig_signals from public.jobs where id=$1',[fixtureId(4)])).rows[0];
  assert.deepEqual(conflictRow.elig_signals.infer,{scope:'latest'});
  assert.deepEqual(conflictRow.elig_signals.verification,observation('ok','2026-12-20T00:00:00Z'));
});

test('RPC accepts a full 50-row batch and enforces the batch cap and input contract',async t=>{
  const db=await setup();t.after(()=>db.close());
  const batch=[];
  for(let n=1;n<=50;n++)batch.push(update(n,await expectedEtag(db,n),'dead',observation('dead',at)));
  const result=await rpc(db,batch);
  assert.equal(result.length,50);
  assert.ok(result.every(r=>r.outcome==='saved'));
  const tooLarge=[...batch,batch[0]];
  await assert.rejects(()=>rpc(db,tooLarge),/at most 50/);
  await assert.rejects(()=>rpc(db,[{...batch[0],expected_etag:'invalid'}]),/SHA-256/);
  await assert.rejects(()=>rpc(db,[batch[0],batch[0]]),/duplicate job_id/);
});

test('application writer sends 50 jobs through one real local Postgres RPC and reports its result',async t=>{
  const db=await setup();t.after(()=>db.close());
  let requests=0;
  const client={rpc:async(name,args)=>{
    assert.equal(name,'persist_job_verifications');requests++;
    try {return {data:await rpc(db,args.p_updates),error:null};}
    catch(error) {return {data:null,error};}
  }};
  const selected=(await db.query('select id,elig_signals,elig_signals_etag from public.jobs where id <= $1 order by id limit 50',[fixtureId(50)])).rows;
  const input=selected.map((row,index)=>({...row,status:'unknown',verification:observation('unknown',at,{reason:`check ${index}`})}));
  const result=await persistVerifications(client,input);
  assert.equal(requests,1);
  assert.equal(result.rpcCalls,1);assert.equal(result.saved,50);assert.deepEqual(result.failedIds,[]);
});

test('role grants keep the RPC unavailable to public client roles',async t=>{
  const db=await setup();t.after(()=>db.close());
  const result=(await db.query(`select has_function_privilege('anon','public.persist_job_verifications(jsonb)','execute') as anon_can_call,
    has_function_privilege('authenticated','public.persist_job_verifications(jsonb)','execute') as authenticated_can_call,
    has_function_privilege('service_role','public.persist_job_verifications(jsonb)','execute') as service_can_call`)).rows[0];
  assert.equal(result.anon_can_call,false);
  assert.equal(result.authenticated_can_call,false);
  assert.equal(result.service_can_call,true);
});

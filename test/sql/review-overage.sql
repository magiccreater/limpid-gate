begin;
do $$
declare
 rev bigint; inst bigint; job bigint; tok uuid := gen_random_uuid(); rid uuid; d date := current_date;
begin
 select revision_id,installation_id into rev,inst from public.limpid_sync_revision(42,'example',1,'example/demo',1,repeat('a',40),repeat('b',40),'sha256:'||repeat('c',64));
 select public.limpid_enqueue_review(rev) into job;
 update public.review_jobs set lease_token=tok,lease_until=now()+interval '1 minute' where id=job;
 rid:=public.limpid_reserve_review_job(job,tok,d,0.90,1);
 assert rid is not null;
 assert public.limpid_settle_review_job(job,rid,1.10);
 assert not public.limpid_settle_review_job(job,rid,1.10);
 assert (select cost_usd=1.10 and reserved_usd=0 and reviews=1 from public.review_spend where installation_id=inst and day=d);
 assert public.limpid_reserve_review_job(job,tok,d,0.01,2) is null,'overage failed to stop new reservations';
 assert not public.limpid_reserve_review_budget(inst,d,0.01,2);
 rid:=public.limpid_reserve_review_job(job,tok,d+1,0.80,1);
 assert rid is not null;
 assert public.limpid_settle_review_job(job,rid,0.8000000000000001);
 assert public.limpid_reserve_review_job(job,tok,d+1,0.20,1) is not null;
 rid:=public.limpid_reserve_review_job(job,tok,d+2,0.20,1);
 assert public.limpid_meter_review_job(job,rid,0.10,true);
 assert public.limpid_reserve_review_job(job,tok,d+2,0.01,1) is null;
 assert not has_function_privilege('anon','public.limpid_meter_review_job(bigint,uuid,numeric,boolean)','EXECUTE');
end $$;
rollback;

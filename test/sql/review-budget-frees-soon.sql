begin;
do $$
declare
 rev bigint; rev2 bigint; job2 bigint; tok2 uuid := gen_random_uuid(); refused boolean := false; inst bigint; job bigint; tok uuid := gen_random_uuid(); rid uuid; d date := current_date; t timestamptz := now();
begin
 select revision_id,installation_id into rev,inst from public.limpid_sync_revision(42,'example',1,'example/demo',1,repeat('a',40),repeat('b',40),'sha256:'||repeat('c',64));
 select public.limpid_enqueue_review(rev) into job;
 assert not public.limpid_review_budget_frees_soon(inst,d,0.1,1,t),'no spend row';
 update public.review_jobs set lease_token=tok,lease_until=t+interval '1 minute' where id=job;
 rid:=public.limpid_reserve_review_job(job,tok,d,0.80,1);
 assert not public.limpid_reserve_review_budget(inst,d,0.40,1);
 assert public.limpid_review_budget_frees_soon(inst,d,0.40,1,t),'a live lease holds the budget';
 assert not public.limpid_review_budget_frees_soon(inst,d,0.40,1,t+interval '1 minute'),'an expired lease must not count';
 assert not public.limpid_review_budget_frees_soon(inst,d+1,0.40,1,t),'another day';
 assert not public.limpid_review_budget_frees_soon(inst+1,d,0.40,1,t),'another installation';
 assert public.limpid_settle_review_job(job,rid,0.10);
 assert public.limpid_review_budget_frees_soon(inst,d,0.40,1,t),'settled since the refusal: it fits now';
 assert not public.limpid_review_budget_frees_soon(inst,d,0.95,1,t),'spend alone leaves no room';
 rid:=public.limpid_reserve_review_job(job,tok,d,0.10,1);
 assert public.limpid_meter_review_job(job,rid,0.10,true);
 assert not public.limpid_review_budget_frees_soon(inst,d,0.01,1,t),'an overage freezes the day';
 -- Only what live runs hold counts: job is dead (0.80, then 0.40), job2 is running.
 select revision_id into rev2 from public.limpid_sync_revision(42,'example',1,'example/demo',2,repeat('d',40),repeat('b',40),'sha256:'||repeat('c',64));
 select public.limpid_enqueue_review(rev2) into job2;
 update public.review_jobs set lease_token=tok2,lease_until=t+interval '1 minute' where id=job2;
 update public.review_jobs set lease_until=t where id=job;
 perform public.limpid_reserve_review_job(job,tok,d+2,0.80,1);
 perform public.limpid_reserve_review_job(job2,tok2,d+2,0.05,1);
 assert not public.limpid_review_budget_frees_soon(inst,d+2,0.30,1,t),'dead 0.80 leaves no room for 0.30';
 perform public.limpid_reserve_review_job(job,tok,d+3,0.40,1);
 perform public.limpid_reserve_review_job(job2,tok2,d+3,0.50,1);
 assert not public.limpid_reserve_review_budget(inst,d+3,0.30,1);
 assert public.limpid_review_budget_frees_soon(inst,d+3,0.30,1,t),'live 0.50 will make room for 0.30';
 begin
  perform public.limpid_review_budget_frees_soon(inst,d,-0.5,1,t);
 exception when invalid_parameter_value then refused := true;
 end;
 assert refused,'a negative amount must be refused';
 assert not has_function_privilege('anon','public.limpid_review_budget_frees_soon(bigint,date,numeric,numeric,timestamptz)','EXECUTE');
 assert not has_function_privilege('authenticated','public.limpid_review_budget_frees_soon(bigint,date,numeric,numeric,timestamptz)','EXECUTE');
end $$;
rollback;

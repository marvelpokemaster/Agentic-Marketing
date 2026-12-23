-- SECURITY FIX: Supabase default privileges grant EXECUTE on new public
-- functions directly to anon and authenticated. Revoking from PUBLIC alone did
-- not remove those grants, so the public anon key could call campaign_start,
-- campaign_pending, campaign_retry_stage, campaign_claim, campaign_complete,
-- campaign_fail, campaign_enqueue and serpapi_try_acquire.
--
-- Revoke from anon and authenticated explicitly, and keep service_role execute.

do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and (p.proname like 'campaign\_%' escape '\' or p.proname like 'serpapi\_%' escape '\')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', r.sig);
    end if;
  end loop;
end $$;

-- Stop future functions in public from picking up default grants for anon/authenticated.
do $$
begin
  begin
    alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
  exception when insufficient_privilege then
    null;
  end;
  begin
    alter default privileges in schema public revoke execute on functions from anon, authenticated;
  exception when insufficient_privilege then
    null;
  end;
end $$;

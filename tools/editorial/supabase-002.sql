-- Apply after supabase-001.sql on the dedicated project authorized by the owner.
begin;

create function public.dday_editorial_can_publish(p_workspace text, p_subject uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object('allowed', exists (
    select 1 from public.dday_editorial_members m
    join auth.users u on u.id = m.subject
    where m.workspace = p_workspace and m.subject = p_subject
      and m.role = 'administrator' and m.revoked_at is null
      and (m.expires_at is null or m.expires_at > pg_catalog.clock_timestamp())
      and (u.banned_until is null or u.banned_until <= pg_catalog.clock_timestamp())
  ));
$$;

revoke all on function public.dday_editorial_can_publish(text, uuid) from public, anon, authenticated;
grant execute on function public.dday_editorial_can_publish(text, uuid) to service_role;

commit;

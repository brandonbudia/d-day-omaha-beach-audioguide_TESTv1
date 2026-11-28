-- Apply only to the dedicated Supabase project after an authorized owner review.
-- No accounts, roles or workspaces are seeded automatically.
begin;

create table public.dday_editorial_workspaces (
  id text primary key check (id ~ '^[a-z0-9][a-z0-9_-]{0,63}$')
);
create table public.dday_editorial_members (
  workspace text not null references public.dday_editorial_workspaces(id),
  subject uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('editor', 'administrator')),
  expires_at timestamptz,
  revoked_at timestamptz,
  primary key (workspace, subject)
);
create table public.dday_editorial_drafts (
  workspace text primary key references public.dday_editorial_workspaces(id),
  revision text not null check (revision ~ '^[a-f0-9]{64}$'),
  draft jsonb not null,
  author uuid not null,
  saved_at timestamptz not null default clock_timestamp()
);
create table public.dday_editorial_draft_history (
  workspace text not null references public.dday_editorial_workspaces(id),
  revision text not null check (revision ~ '^[a-f0-9]{64}$'),
  previous_revision text check (previous_revision ~ '^[a-f0-9]{64}$'),
  draft jsonb not null,
  author uuid not null,
  saved_at timestamptz not null default clock_timestamp(),
  primary key (workspace, revision)
);
create table public.dday_editorial_uploads (
  workspace text not null references public.dday_editorial_workspaces(id),
  id uuid not null default gen_random_uuid(),
  author uuid not null,
  kind text not null check (kind in ('image', 'audio')),
  name text not null,
  mime text not null,
  bytes integer not null,
  issued_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  sha256 text check (sha256 ~ '^[a-f0-9]{64}$'),
  primary key (workspace, id)
);
create index dday_editorial_uploads_age on public.dday_editorial_uploads (workspace, issued_at);
create table public.dday_editorial_media (
  workspace text not null references public.dday_editorial_workspaces(id),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  mime text not null,
  bytes integer not null,
  author uuid not null,
  verified_at timestamptz not null default clock_timestamp(),
  primary key (workspace, sha256)
);
create table public.dday_editorial_publication_state (
  workspace text primary key references public.dday_editorial_workspaces(id),
  revision integer not null check (revision >= 0),
  body jsonb not null check (jsonb_typeof(body) = 'object')
);

alter table public.dday_editorial_workspaces enable row level security;
alter table public.dday_editorial_members enable row level security;
alter table public.dday_editorial_drafts enable row level security;
alter table public.dday_editorial_draft_history enable row level security;
alter table public.dday_editorial_uploads enable row level security;
alter table public.dday_editorial_media enable row level security;
alter table public.dday_editorial_publication_state enable row level security;
revoke all on public.dday_editorial_workspaces, public.dday_editorial_members, public.dday_editorial_drafts,
  public.dday_editorial_draft_history, public.dday_editorial_uploads, public.dday_editorial_media,
  public.dday_editorial_publication_state from public, anon, authenticated;
grant select, insert, update on public.dday_editorial_publication_state to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dday-editorial-private', 'dday-editorial-private', false, 31457280, array['image/png', 'image/jpeg', 'image/webp', 'audio/mpeg']);

-- Isolate this bucket even if the project already has permissive policies for other buckets.
-- Direct browser upload uses a path-bound signed capability issued by the server.
create policy dday_editorial_storage_isolation on storage.objects as restrictive
  for all to anon, authenticated
  using (bucket_id <> 'dday-editorial-private')
  with check (bucket_id <> 'dday-editorial-private');

-- Auth verified the user JWT upstream. Only the server may supply these trusted claims.
-- Lock the session/membership rows to serialize a successful operation with revocation.
create function public.dday_editorial_session(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare member_role text;
begin
  perform 1 from auth.sessions s join auth.users u on u.id = s.user_id
    where s.id = p_session and s.user_id = p_subject and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= clock_timestamp())
      and (s.not_after is null or s.not_after > clock_timestamp()) for share of s, u;
  if not found or p_expires_at is null or p_expires_at <= clock_timestamp() then
    return jsonb_build_object('active', false, 'role', null);
  end if;
  select m.role into member_role from public.dday_editorial_members m
    where m.workspace = p_workspace and m.subject = p_subject and m.revoked_at is null
      and (m.expires_at is null or m.expires_at > clock_timestamp()) for share;
  if p_expires_at <= clock_timestamp() then return jsonb_build_object('active', false, 'role', null); end if;
  return jsonb_build_object('active', true, 'role', member_role);
end;
$$;

create function public.dday_editorial_require_member(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.dday_editorial_session(p_workspace, p_subject, p_session, p_expires_at)->>'role', '') not in ('editor', 'administrator') then
    raise exception using errcode = '42501', message = 'Editorial access denied';
  end if;
end;
$$;

create function public.dday_editorial_read_draft(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare saved public.dday_editorial_drafts%rowtype;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  select * into saved from public.dday_editorial_drafts d where d.workspace = p_workspace;
  return jsonb_build_object('revision', saved.revision, 'draft', saved.draft);
end;
$$;

create function public.dday_editorial_save_draft(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz,
  p_draft jsonb, p_expected text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare previous text; next_revision text; saved_at timestamptz;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  if jsonb_typeof(p_draft) is distinct from 'object' or octet_length(p_draft::text) > 1048576
      or (p_expected is not null and p_expected !~ '^[a-f0-9]{64}$') then
    return jsonb_build_object('invalid', true);
  end if;
  perform 1 from public.dday_editorial_workspaces w where w.id = p_workspace for update;
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  select d.revision into previous from public.dday_editorial_drafts d where d.workspace = p_workspace;
  if previous is distinct from p_expected then return jsonb_build_object('conflict', true, 'revision', previous); end if;
  next_revision := encode(sha256(convert_to(jsonb_build_array(p_workspace, previous, p_draft)::text, 'UTF8')), 'hex');
  saved_at := clock_timestamp();
  insert into public.dday_editorial_draft_history (workspace, revision, previous_revision, draft, author, saved_at)
    values (p_workspace, next_revision, previous, p_draft, p_subject, saved_at);
  insert into public.dday_editorial_drafts (workspace, revision, draft, author, saved_at)
    values (p_workspace, next_revision, p_draft, p_subject, saved_at)
    on conflict (workspace) do update set revision = excluded.revision, draft = excluded.draft,
      author = excluded.author, saved_at = excluded.saved_at;
  return jsonb_build_object('revision', next_revision);
end;
$$;

create function public.dday_editorial_issue_upload(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz,
  p_kind text, p_name text, p_mime text, p_bytes integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare ticket public.dday_editorial_uploads%rowtype;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  if p_name is null or char_length(p_name) not between 1 and 255 or p_bytes is null or not coalesce((
    (p_kind = 'image' and p_mime in ('image/png', 'image/jpeg', 'image/webp') and p_bytes between 1 and 10485760) or
    (p_kind = 'audio' and p_mime = 'audio/mpeg' and p_bytes between 1 and 31457280)), false) then
    return jsonb_build_object('invalid', true);
  end if;
  perform 1 from public.dday_editorial_workspaces w where w.id = p_workspace for update;
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  if (select count(*) from public.dday_editorial_uploads u where u.workspace = p_workspace and u.author = p_subject and u.sha256 is null and u.expires_at > clock_timestamp()) >= 3
     or (select count(*) from public.dday_editorial_uploads u where u.workspace = p_workspace and u.issued_at > clock_timestamp() - interval '24 hours') >= 24 then
    return jsonb_build_object('limit', true);
  end if;
  insert into public.dday_editorial_uploads (workspace, author, kind, name, mime, bytes, expires_at)
    values (p_workspace, p_subject, p_kind, p_name, p_mime, p_bytes, clock_timestamp() + interval '2 hours') returning * into ticket;
  return jsonb_build_object('id', ticket.id, 'expiresAt', ticket.expires_at);
end;
$$;

create function public.dday_editorial_read_upload(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz, p_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare ticket public.dday_editorial_uploads%rowtype;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  select * into ticket from public.dday_editorial_uploads u where u.workspace = p_workspace and u.id = p_id
    and u.author = p_subject and u.expires_at > clock_timestamp();
  if not found then return jsonb_build_object('missing', true); end if;
  return jsonb_build_object('name', ticket.name, 'kind', ticket.kind, 'mime', ticket.mime, 'bytes', ticket.bytes, 'sha256', ticket.sha256);
end;
$$;

create function public.dday_editorial_finish_upload(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz,
  p_id uuid, p_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare ticket public.dday_editorial_uploads%rowtype;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  select * into ticket from public.dday_editorial_uploads u where u.workspace = p_workspace and u.id = p_id
    and u.author = p_subject and u.expires_at > clock_timestamp() for update;
  if not found then return jsonb_build_object('missing', true); end if;
  if p_sha256 is null or p_sha256 !~ '^[a-f0-9]{64}$' or (ticket.sha256 is not null and ticket.sha256 <> p_sha256) then
    return jsonb_build_object('invalid', true);
  end if;
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  insert into public.dday_editorial_media (workspace, sha256, mime, bytes, author)
    values (p_workspace, p_sha256, ticket.mime, ticket.bytes, p_subject) on conflict (workspace, sha256) do nothing;
  if not exists (select 1 from public.dday_editorial_media m where m.workspace = p_workspace and m.sha256 = p_sha256
    and m.mime = ticket.mime and m.bytes = ticket.bytes) then raise exception 'Conflicting media metadata'; end if;
  update public.dday_editorial_uploads u set sha256 = p_sha256 where u.workspace = p_workspace and u.id = p_id;
  return jsonb_build_object('verified', true);
end;
$$;

create function public.dday_editorial_read_media(p_workspace text, p_subject uuid, p_session uuid, p_expires_at timestamptz, p_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare media public.dday_editorial_media%rowtype;
begin
  perform public.dday_editorial_require_member(p_workspace, p_subject, p_session, p_expires_at);
  select * into media from public.dday_editorial_media m where m.workspace = p_workspace and m.sha256 = p_sha256;
  if not found then return jsonb_build_object('missing', true); end if;
  return jsonb_build_object('mime', media.mime, 'bytes', media.bytes);
end;
$$;

revoke all on function public.dday_editorial_session(text, uuid, uuid, timestamptz),
  public.dday_editorial_require_member(text, uuid, uuid, timestamptz),
  public.dday_editorial_read_draft(text, uuid, uuid, timestamptz),
  public.dday_editorial_save_draft(text, uuid, uuid, timestamptz, jsonb, text),
  public.dday_editorial_issue_upload(text, uuid, uuid, timestamptz, text, text, text, integer),
  public.dday_editorial_read_upload(text, uuid, uuid, timestamptz, uuid),
  public.dday_editorial_finish_upload(text, uuid, uuid, timestamptz, uuid, text),
  public.dday_editorial_read_media(text, uuid, uuid, timestamptz, text) from public, anon, authenticated;
grant execute on function public.dday_editorial_session(text, uuid, uuid, timestamptz),
  public.dday_editorial_read_draft(text, uuid, uuid, timestamptz),
  public.dday_editorial_save_draft(text, uuid, uuid, timestamptz, jsonb, text),
  public.dday_editorial_issue_upload(text, uuid, uuid, timestamptz, text, text, text, integer),
  public.dday_editorial_read_upload(text, uuid, uuid, timestamptz, uuid),
  public.dday_editorial_finish_upload(text, uuid, uuid, timestamptz, uuid, text),
  public.dday_editorial_read_media(text, uuid, uuid, timestamptz, text) to service_role;

commit;

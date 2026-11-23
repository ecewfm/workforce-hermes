-- ============================================================================
-- Per-project API links: one link = direct read/write access to ONE project.
--
-- The task view's "API access" (Admins) now hands out
--   /api/task?taskId=<id>&key=htk_<64 hex>
-- and that link alone is enough — no separate TASK_API_KEY. The key only
-- works for its own project; "Reset link" swaps it, which cuts off every old
-- copy. Keys live in the private schema (never on the REST API); the Task API
-- checks them with the service role.
-- ============================================================================

create table if not exists private.task_api_keys (
  task_id      text primary key references public.tasks (id) on delete cascade,
  api_key      text not null unique,
  created_by   text,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz
);
alter table private.task_api_keys enable row level security;
revoke all on private.task_api_keys from public, anon, authenticated;

-- 256 bits from two random UUIDs (gen_random_uuid uses the strong RNG).
create or replace function private.new_task_api_key() returns text
  language sql volatile set search_path = ''
  as $$ select 'htk_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '') $$;

create or replace function private.task_api_link_json(k private.task_api_keys) returns jsonb
  language sql stable set search_path = ''
  as $$ select jsonb_strip_nulls(jsonb_build_object('key', k.api_key, 'createdBy', k.created_by,
          'createdAt', private.ms(k.created_at), 'lastUsedAt', private.ms(k.last_used_at))) $$;

-- The project's link (made the first time someone asks). Admins only.
create or replace function public.get_task_api_link(p_task_id text) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
declare k private.task_api_keys;
begin
  perform private.require(private.is_admin_level() and private.can_access_task(p_task_id), 'Only Admins can see a project''s API link.');
  select * into k from private.task_api_keys where task_id = p_task_id;
  if not found then
    insert into private.task_api_keys (task_id, api_key, created_by)
    values (p_task_id, private.new_task_api_key(), private.actor_name(null))
    returning * into k;
  end if;
  return private.task_api_link_json(k);
end $$;

-- A new link; the old one stops working at once.
create or replace function public.reset_task_api_link(p_task_id text) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
declare k private.task_api_keys;
begin
  perform private.require(private.is_admin_level() and private.can_access_task(p_task_id), 'Only Admins can reset a project''s API link.');
  insert into private.task_api_keys (task_id, api_key, created_by)
  values (p_task_id, private.new_task_api_key(), private.actor_name(null))
  on conflict (task_id) do update set api_key = excluded.api_key, created_by = excluded.created_by,
                                      created_at = now(), last_used_at = null
  returning * into k;
  perform private.log('TASK_API_LINK_RESET', p_task_id, 'API link reset');
  return private.task_api_link_json(k);
end $$;

-- For the Task API (service role only): which project a key opens, or null.
create or replace function public.check_task_api_key(p_key text) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
declare tid text;
begin
  if p_key is null or p_key !~ '^htk_[0-9a-f]{64}$' then return null; end if;
  select task_id into tid from private.task_api_keys where api_key = p_key;
  if tid is not null then
    update private.task_api_keys set last_used_at = now()
    where task_id = tid and (last_used_at is null or last_used_at < now() - interval '1 minute');
  end if;
  return tid;
end $$;

do $$
begin
  revoke execute on function public.get_task_api_link(text) from public, anon;
  grant execute on function public.get_task_api_link(text) to authenticated, service_role;
  revoke execute on function public.reset_task_api_link(text) from public, anon;
  grant execute on function public.reset_task_api_link(text) to authenticated, service_role;
  revoke execute on function public.check_task_api_key(text) from public, anon, authenticated;
  grant execute on function public.check_task_api_key(text) to service_role;
  revoke execute on function private.new_task_api_key() from public, anon, authenticated;
  revoke execute on function private.task_api_link_json(private.task_api_keys) from public, anon, authenticated;
end $$;

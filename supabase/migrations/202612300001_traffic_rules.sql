create extension if not exists pgcrypto;

create table if not exists public.rule_sources (
  id uuid primary key default gen_random_uuid(),
  source_name text not null,
  authority text not null,
  source_url text not null unique,
  source_type text not null,
  publication_date date,
  last_checked_at timestamptz,
  verification_status text not null default 'unverified'
    check (verification_status in ('verified', 'pending', 'unverified', 'expired')),
  check (
    verification_status <> 'verified' or (
      source_url ~ '^https://([A-Za-z0-9-]+\.)+gov\.tw(/|$)' and
      last_checked_at is not null and last_checked_at <= now()
    )
  )
);

create table if not exists public.traffic_rules (
  id uuid primary key default gen_random_uuid(),
  violation_type text not null unique,
  violation_name text not null,
  description text not null default '',
  law_name text,
  article_number text,
  paragraph text,
  item text,
  official_source_url text,
  source_authority text,
  source_id uuid references public.rule_sources(id),
  effective_date date,
  expiration_date date,
  verification_status text not null default 'unverified'
    check (verification_status in ('verified', 'pending', 'unverified', 'expired')),
  last_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expiration_date is null or effective_date is null or expiration_date >= effective_date),
  check (
    verification_status <> 'verified' or (
      law_name is not null and article_number is not null and
      official_source_url is not null and
      official_source_url ~ '^https://([A-Za-z0-9-]+\.)+gov\.tw(/|$)' and
      source_authority is not null and source_id is not null and effective_date is not null and
      last_verified_at is not null and last_verified_at <= now()
    )
  )
);

create table if not exists public.penalty_ranges (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references public.traffic_rules(id) on delete cascade,
  vehicle_type text not null,
  fine_min integer,
  fine_max integer,
  applicable_condition text not null,
  official_source_url text,
  effective_date date,
  expiration_date date,
  verification_status text not null default 'unverified'
    check (verification_status in ('verified', 'pending', 'unverified', 'expired')),
  last_verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (fine_min is null or fine_min >= 0),
  check (fine_max is null or fine_max >= 0),
  check (fine_min is null or fine_max is null or fine_max >= fine_min),
  check (expiration_date is null or effective_date is null or expiration_date >= effective_date),
  check (
    verification_status <> 'verified' or (
      fine_min is not null and fine_max is not null and
      official_source_url is not null and
      official_source_url ~ '^https://([A-Za-z0-9-]+\.)+gov\.tw(/|$)' and
      effective_date is not null and
      last_verified_at is not null and last_verified_at <= now()
    )
  )
);

create unique index if not exists penalty_ranges_natural_key
  on public.penalty_ranges (rule_id, vehicle_type, applicable_condition, coalesce(effective_date, date '0001-01-01'));
create index if not exists traffic_rules_status_type_idx
  on public.traffic_rules (violation_type, verification_status);
create index if not exists penalty_ranges_rule_scope_idx
  on public.penalty_ranges (rule_id, vehicle_type, applicable_condition, verification_status);

create table if not exists public.rule_versions (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references public.traffic_rules(id),
  previous_value jsonb,
  updated_value jsonb not null,
  change_reason text not null,
  effective_date date,
  updated_at timestamptz not null default now()
);

create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists traffic_rules_set_updated_at on public.traffic_rules;
create trigger traffic_rules_set_updated_at before update on public.traffic_rules
for each row execute function public.set_updated_at();
drop trigger if exists penalty_ranges_set_updated_at on public.penalty_ranges;
create trigger penalty_ranges_set_updated_at before update on public.penalty_ranges
for each row execute function public.set_updated_at();

alter table public.rule_sources enable row level security;
alter table public.traffic_rules enable row level security;
alter table public.penalty_ranges enable row level security;
alter table public.rule_versions enable row level security;

revoke all on public.rule_sources, public.traffic_rules, public.penalty_ranges, public.rule_versions from anon, authenticated;
revoke all on public.rule_sources, public.traffic_rules, public.penalty_ranges, public.rule_versions from service_role;
grant select on public.rule_sources, public.traffic_rules, public.penalty_ranges, public.rule_versions to service_role;

drop function if exists public.import_traffic_rule(jsonb, jsonb, jsonb, text);
drop function if exists public.import_traffic_rule(jsonb, jsonb, jsonb, text, text, boolean);
create or replace function public.import_traffic_rule(
  p_rule jsonb,
  p_penalties jsonb,
  p_source jsonb,
  p_change_reason text,
  p_snapshot_mode text,
  p_confirm_full_snapshot boolean,
  p_allow_verified_downgrade boolean
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_source rule_sources%rowtype;
  v_rule traffic_rules%rowtype;
  v_previous_value jsonb;
  v_current_value jsonb;
  v_previous_source jsonb;
  v_current_source jsonb;
  v_impacted_rules jsonb;
  v_impacted_rule jsonb;
  v_penalty jsonb;
  v_existing penalty_ranges%rowtype;
  v_status text;
  v_source_id uuid;
  v_version_effective_date date;
  v_import_effective_date date;
begin
  if coalesce(jsonb_typeof(p_rule), '') <> 'object' or
     coalesce(jsonb_typeof(p_penalties), '') <> 'array' then
    raise exception 'rule must be an object and penalties must be an array';
  end if;
  if p_snapshot_mode is null or p_snapshot_mode not in ('full', 'partial') then
    raise exception 'snapshot_mode must be explicitly set to full or partial';
  end if;
  if p_snapshot_mode = 'partial' and coalesce(p_confirm_full_snapshot, false) then
    raise exception 'confirm_full_snapshot may only be used with full snapshot mode';
  end if;
  if coalesce(p_rule->>'violation_type', '') !~ '^[a-z0-9-]{1,80}$' or
     nullif(trim(p_rule->>'violation_name'), '') is null then
    raise exception 'rule violation_type and violation_name are required';
  end if;
  if nullif(trim(p_change_reason), '') is null then
    raise exception 'change reason is required';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_rule->>'violation_type', 0));
  if jsonb_typeof(p_source) = 'object' and nullif(p_source->>'source_url', '') is not null then
    perform pg_advisory_xact_lock(hashtextextended('source:' || (p_source->>'source_url'), 0));
  end if;
  v_import_effective_date := coalesce(nullif(p_rule->>'effective_date', '')::date, current_date);
  if v_import_effective_date > current_date then
    raise exception '目前 schema 為單一現行規則結構，不支援預先匯入未來生效版本';
  end if;
  v_status := coalesce(p_rule->>'verification_status', 'unverified');
  if v_status not in ('verified', 'pending', 'unverified', 'expired') then
    raise exception 'invalid rule verification_status';
  end if;
  if v_status <> 'verified' and not coalesce(p_allow_verified_downgrade, false) and exists (
    select 1
    from traffic_rules existing_rule
    where existing_rule.violation_type = p_rule->>'violation_type'
      and existing_rule.verification_status = 'verified'
  ) then
    raise exception 'downgrading an existing verified rule requires allow_verified_downgrade';
  end if;
  if p_snapshot_mode = 'full' and (
    jsonb_array_length(p_penalties) = 0 or exists (
      select 1
      from traffic_rules existing_rule
      where existing_rule.violation_type = p_rule->>'violation_type'
        and existing_rule.verification_status = 'verified'
    )
  ) and not coalesce(p_confirm_full_snapshot, false) then
    raise exception 'full snapshot requires confirm_full_snapshot for an empty penalties array or an existing verified rule';
  end if;
  if v_status = 'verified' and (
    nullif(p_rule->>'law_name', '') is null or
    nullif(p_rule->>'article_number', '') is null or
    nullif(p_rule->>'official_source_url', '') is null or
    nullif(p_rule->>'source_authority', '') is null or
    nullif(p_rule->>'effective_date', '') is null or
    nullif(p_rule->>'last_verified_at', '') is null or
    nullif(p_source->>'source_url', '') is null or
    p_source->>'source_url' <> p_rule->>'official_source_url' or
    coalesce(p_source->>'verification_status', 'verified') <> 'verified'
  ) then
    raise exception 'verified rules require law, article, official source, effective date, and verification date';
  end if;

  select jsonb_build_object(
    'rule', to_jsonb(t) - 'created_at' - 'updated_at',
    'source', to_jsonb(s),
    'penalty_ranges', coalesce((
      select jsonb_agg(to_jsonb(p) - 'created_at' - 'updated_at'
        order by p.vehicle_type, p.applicable_condition, p.effective_date)
      from penalty_ranges p where p.rule_id = t.id
    ), '[]'::jsonb)
  ) into v_previous_value
  from traffic_rules t
  left join rule_sources s on s.id = t.source_id
  where t.violation_type = p_rule->>'violation_type';

  if jsonb_typeof(p_source) = 'object' and nullif(p_source->>'source_url', '') is not null then
    select to_jsonb(s) into v_previous_source
      from rule_sources s
      where s.source_url = p_source->>'source_url'
      for update;
    if v_previous_source is not null then
      select coalesce(jsonb_agg(jsonb_build_object(
        'rule_id', t.id,
        'rule', to_jsonb(t) - 'created_at' - 'updated_at',
        'penalty_ranges', coalesce((
          select jsonb_agg(to_jsonb(p) - 'created_at' - 'updated_at'
            order by p.vehicle_type, p.applicable_condition, p.effective_date)
          from penalty_ranges p where p.rule_id = t.id
        ), '[]'::jsonb)
      )), '[]'::jsonb) into v_impacted_rules
      from traffic_rules t
      join rule_sources s on s.id = t.source_id
      where s.source_url = p_source->>'source_url'
        and t.violation_type <> p_rule->>'violation_type';
    else
      v_impacted_rules := '[]'::jsonb;
    end if;
    insert into rule_sources (source_name, authority, source_url, source_type, publication_date, last_checked_at, verification_status)
    values (
      coalesce(p_source->>'source_name', p_source->>'authority'),
      p_source->>'authority',
      p_source->>'source_url',
      coalesce(p_source->>'source_type', 'official'),
      nullif(p_source->>'publication_date', '')::date,
      nullif(p_source->>'last_checked_at', '')::timestamptz,
      coalesce(p_source->>'verification_status', v_status)
    )
    on conflict (source_url) do update set
      source_name = excluded.source_name,
      authority = excluded.authority,
      source_type = excluded.source_type,
      publication_date = excluded.publication_date,
      last_checked_at = excluded.last_checked_at,
      verification_status = excluded.verification_status
    returning * into v_source;
    v_source_id := v_source.id;
    v_current_source := to_jsonb(v_source);
  end if;

  insert into traffic_rules (
    violation_type, violation_name, description, law_name, article_number, paragraph, item,
    official_source_url, source_authority, source_id, effective_date, expiration_date,
    verification_status, last_verified_at
  ) values (
    p_rule->>'violation_type', p_rule->>'violation_name', coalesce(p_rule->>'description', ''),
    p_rule->>'law_name', p_rule->>'article_number', p_rule->>'paragraph', p_rule->>'item',
    p_rule->>'official_source_url', p_rule->>'source_authority', v_source_id,
    nullif(p_rule->>'effective_date', '')::date, nullif(p_rule->>'expiration_date', '')::date,
    v_status, nullif(p_rule->>'last_verified_at', '')::timestamptz
  )
  on conflict (violation_type) do update set
    violation_name = excluded.violation_name,
    description = excluded.description,
    law_name = excluded.law_name,
    article_number = excluded.article_number,
    paragraph = excluded.paragraph,
    item = excluded.item,
    official_source_url = excluded.official_source_url,
    source_authority = excluded.source_authority,
    source_id = coalesce(excluded.source_id, traffic_rules.source_id),
    effective_date = excluded.effective_date,
    expiration_date = excluded.expiration_date,
    verification_status = excluded.verification_status,
    last_verified_at = excluded.last_verified_at
  returning * into v_rule;

  if p_snapshot_mode = 'full' then
    update penalty_ranges old_range
      set verification_status = 'expired',
          expiration_date = case
            when old_range.effective_date is null then
              least(coalesce(old_range.expiration_date, v_import_effective_date - 1), v_import_effective_date - 1)
            else
              greatest(old_range.effective_date,
                least(coalesce(old_range.expiration_date, v_import_effective_date - 1), v_import_effective_date - 1))
          end
      where old_range.rule_id = v_rule.id
        and old_range.verification_status <> 'expired'
        and not exists (
          select 1
          from jsonb_array_elements(p_penalties) incoming
          where incoming->>'vehicle_type' = old_range.vehicle_type
            and incoming->>'applicable_condition' = old_range.applicable_condition
            and nullif(incoming->>'effective_date', '')::date is not distinct from old_range.effective_date
        );
  end if;

  for v_penalty in select value from jsonb_array_elements(p_penalties)
  loop
    if coalesce(v_penalty->>'verification_status', 'unverified') not in ('verified', 'pending', 'unverified', 'expired') then
      raise exception 'invalid penalty verification_status';
    end if;
    if v_penalty->>'verification_status' = 'verified' and (
      nullif(v_penalty->>'fine_min', '') is null or
      nullif(v_penalty->>'fine_max', '') is null or
      nullif(v_penalty->>'official_source_url', '') is null or
      nullif(v_penalty->>'effective_date', '') is null or
      nullif(v_penalty->>'last_verified_at', '') is null
    ) then
      raise exception 'verified penalty ranges require amounts, official source, effective date, and verification date';
    end if;
    select * into v_existing from penalty_ranges
      where rule_id = v_rule.id
        and vehicle_type = v_penalty->>'vehicle_type'
        and applicable_condition = v_penalty->>'applicable_condition'
        and effective_date is not distinct from nullif(v_penalty->>'effective_date', '')::date;
    insert into penalty_ranges (
      rule_id, vehicle_type, fine_min, fine_max, applicable_condition,
      official_source_url, effective_date, expiration_date, verification_status, last_verified_at
    ) values (
      v_rule.id, v_penalty->>'vehicle_type',
      nullif(v_penalty->>'fine_min', '')::integer, nullif(v_penalty->>'fine_max', '')::integer,
      v_penalty->>'applicable_condition', v_penalty->>'official_source_url',
      nullif(v_penalty->>'effective_date', '')::date, nullif(v_penalty->>'expiration_date', '')::date,
      coalesce(v_penalty->>'verification_status', 'unverified'),
      nullif(v_penalty->>'last_verified_at', '')::timestamptz
    )
    on conflict (rule_id, vehicle_type, applicable_condition, (coalesce(effective_date, date '0001-01-01'))) do update set
      fine_min = excluded.fine_min,
      fine_max = excluded.fine_max,
      official_source_url = excluded.official_source_url,
      effective_date = excluded.effective_date,
      expiration_date = excluded.expiration_date,
      verification_status = excluded.verification_status,
      last_verified_at = excluded.last_verified_at
    returning * into v_existing;
  end loop;

  select jsonb_build_object(
    'rule', to_jsonb(t) - 'created_at' - 'updated_at',
    'source', to_jsonb(s),
    'penalty_ranges', coalesce((
      select jsonb_agg(to_jsonb(p) - 'created_at' - 'updated_at'
        order by p.vehicle_type, p.applicable_condition, p.effective_date)
      from penalty_ranges p where p.rule_id = t.id
    ), '[]'::jsonb)
  ) into v_current_value
  from traffic_rules t
  left join rule_sources s on s.id = t.source_id
  where t.id = v_rule.id;

  if v_previous_source is distinct from v_current_source then
    for v_impacted_rule in select value from jsonb_array_elements(coalesce(v_impacted_rules, '[]'::jsonb))
    loop
      insert into rule_versions (rule_id, previous_value, updated_value, change_reason, effective_date)
      values (
        (v_impacted_rule->>'rule_id')::uuid,
        jsonb_build_object(
          'rule', v_impacted_rule->'rule',
          'source', v_previous_source,
          'penalty_ranges', v_impacted_rule->'penalty_ranges'
        ),
        jsonb_build_object(
          'rule', v_impacted_rule->'rule',
          'source', v_current_source,
          'penalty_ranges', v_impacted_rule->'penalty_ranges'
        ),
        trim(p_change_reason),
        v_import_effective_date
      );
    end loop;
  end if;

  if v_previous_value is distinct from v_current_value then
    select coalesce(min(nullif(value->>'effective_date', '')::date), v_import_effective_date)
      into v_version_effective_date
      from jsonb_array_elements(p_penalties);
    insert into rule_versions (rule_id, previous_value, updated_value, change_reason, effective_date)
    values (
      v_rule.id,
      v_previous_value,
      v_current_value,
      trim(p_change_reason),
      v_version_effective_date
    );
  end if;

  return jsonb_build_object('rule_id', v_rule.id, 'violation_type', v_rule.violation_type);
end;
$$;

revoke all on function public.import_traffic_rule(jsonb, jsonb, jsonb, text, text, boolean, boolean) from public, anon, authenticated;
grant execute on function public.import_traffic_rule(jsonb, jsonb, jsonb, text, text, boolean, boolean) to service_role;

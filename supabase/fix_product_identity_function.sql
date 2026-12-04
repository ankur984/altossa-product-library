-- Only for a database set up with the first version of 0001_consolidated_schema.sql.
-- Fixes: column reference "key_type" is ambiguous when saving a product with an identifier.
-- Safe to run more than once. New setups already include this.

create or replace function register_product_identity_sources(
  p_entity_kind text,
  p_entity_id uuid,
  p_brand_id uuid,
  p_scope_id uuid,
  p_aliases jsonb default '[]'::jsonb,
  p_keys jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_variable
declare
  alias jsonb;
  identity_key jsonb;
  alias_url text;
  alias_variant text;
  key_type text;
  key_value text;
  key_scope text;
  existing_kind text;
  existing_id uuid;
begin
  if p_entity_kind not in ('catalogue', 'project')
    or jsonb_typeof(p_aliases) <> 'array'
    or jsonb_typeof(p_keys) <> 'array' then
    raise exception 'Invalid product identity registration payload.';
  end if;

  for alias in select value from jsonb_array_elements(p_aliases)
  loop
    alias_url := nullif(alias->>'normalizedUrl', '');
    alias_variant := coalesce(alias->>'variantKey', '');
    if alias_url is null then
      continue;
    end if;
    perform pg_advisory_xact_lock(hashtextextended(
      p_entity_kind || ':' || coalesce(p_scope_id::text, 'global') || ':' ||
      coalesce(p_brand_id::text, 'global') || ':' || alias_url || ':' || alias_variant,
      0
    ));
    select source.entity_kind,
           coalesce(source.catalogue_product_id, source.product_id)
    into existing_kind, existing_id
    from product_identity_sources source
    where coalesce(source.scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
        = coalesce(p_scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
      and coalesce(source.brand_id, '00000000-0000-0000-0000-000000000000'::uuid)
        = coalesce(p_brand_id, '00000000-0000-0000-0000-000000000000'::uuid)
      and source.normalized_url = alias_url
      and source.variant_key = alias_variant
      and source.entity_kind = p_entity_kind;

    if found and existing_id is distinct from p_entity_id then
      return jsonb_build_object(
        'conflictKind', existing_kind,
        'conflictEntityId', existing_id,
        'reason', 'normalized_url'
      );
    end if;
  end loop;

  for identity_key in select value from jsonb_array_elements(p_keys)
  loop
    key_type := nullif(identity_key->>'type', '');
    key_value := nullif(identity_key->>'value', '');
    key_scope := coalesce(nullif(identity_key->>'scope', ''), coalesce(p_brand_id::text, 'global'));
    if key_type is null or key_value is null then
      continue;
    end if;

    perform pg_advisory_xact_lock(hashtextextended(
      p_entity_kind || ':' || key_type || ':' || key_scope || ':' || key_value,
      0
    ));
    select identity.entity_kind,
           coalesce(identity.catalogue_product_id, identity.product_id)
    into existing_kind, existing_id
    from product_identity_keys identity
    where identity.key_type = key_type
      and identity.scope_key = key_scope
      and identity.normalized_value = key_value
      and identity.entity_kind = p_entity_kind;

    if found and existing_id is distinct from p_entity_id then
      return jsonb_build_object(
        'conflictKind', existing_kind,
        'conflictEntityId', existing_id,
        'reason', 'stable_identifier:' || key_type
      );
    end if;
  end loop;

  for alias in select value from jsonb_array_elements(p_aliases)
  loop
    alias_url := nullif(alias->>'normalizedUrl', '');
    alias_variant := coalesce(alias->>'variantKey', '');
    if alias_url is null then
      continue;
    end if;
    insert into product_identity_sources (
      brand_id, scope_id, entity_kind, catalogue_product_id, product_id,
      source_url, normalized_url, variant_key, source_kind, metadata
    )
    values (
      p_brand_id,
      p_scope_id,
      p_entity_kind,
      case when p_entity_kind = 'catalogue' then p_entity_id else null end,
      case when p_entity_kind = 'project' then p_entity_id else null end,
      coalesce(nullif(alias->>'sourceUrl', ''), alias_url),
      alias_url,
      coalesce(alias->>'variantKey', ''),
      coalesce(nullif(alias->>'sourceKind', ''), 'source'),
      coalesce(alias->'metadata', '{}'::jsonb)
    )
    on conflict do nothing;
  end loop;

  for identity_key in select value from jsonb_array_elements(p_keys)
  loop
    key_type := nullif(identity_key->>'type', '');
    key_value := nullif(identity_key->>'value', '');
    key_scope := coalesce(nullif(identity_key->>'scope', ''), coalesce(p_brand_id::text, 'global'));
    if key_type is null or key_value is null then
      continue;
    end if;
    insert into product_identity_keys (
      brand_id, key_type, normalized_value, scope_key, entity_kind,
      catalogue_product_id, product_id, metadata
    )
    values (
      p_brand_id,
      key_type,
      key_value,
      key_scope,
      p_entity_kind,
      case when p_entity_kind = 'catalogue' then p_entity_id else null end,
      case when p_entity_kind = 'project' then p_entity_id else null end,
      coalesce(identity_key->'metadata', '{}'::jsonb)
    )
    on conflict do nothing;
  end loop;

  return jsonb_build_object(
    'conflictKind', null,
    'conflictEntityId', null,
    'reason', null
  );
end;
$$;

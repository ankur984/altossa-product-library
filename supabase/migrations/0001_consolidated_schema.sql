-- Altossa Product Library: complete database setup for a NEW, EMPTY Supabase project.
--
-- How to run: Supabase dashboard -> SQL Editor -> New query -> paste this whole file -> Run.
-- Run it once. It is wrapped in a transaction: if anything fails, nothing is applied.
-- Do not run it against a project that already holds these tables.
--
-- This is the final state of the 27 earlier migration files (0001-0026, with two
-- files numbered 0010), written in dependency order. Backfill statements for old
-- rows are left out because a new database has none.

begin;

-- ===========================================================================
-- 1. Extensions
-- ===========================================================================
create extension if not exists "pgcrypto";
create extension if not exists "pg_trgm";

-- ===========================================================================
-- 2. Trigger functions
-- ===========================================================================
create function set_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create function set_batch_intake_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ===========================================================================
-- 3. Tables (parents before children)
-- ===========================================================================

-- Client workspaces. Isolation is enforced by the server, which scopes every query by project.
create table projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  client_name text,
  description text,
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table brands (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null,
  website_url text,
  description text,
  country text,
  logo_url text,
  logo_storage_path text,
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict,
  brand_import_archived_at timestamptz
);

create table designers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  bio text,
  website_url text,
  created_at timestamptz not null default now()
);

create table categories (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  parent_id uuid references categories(id) on delete set null,
  sort_order int not null default 0,
  created_at timestamptz not null default now()
);

create table products (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null,
  brand_id uuid references brands(id) on delete set null,
  designer_id uuid references designers(id) on delete set null,
  category_id uuid references categories(id) on delete set null,
  description text,
  materials text,
  dimensions text,
  price_text text,
  source_url text,
  canonical_url text,
  source_domain text,
  status text not null default 'published' check (status in ('published', 'draft', 'archived')),
  extraction_status text not null default 'complete' check (extraction_status in ('pending', 'complete', 'partial', 'failed')),
  search_text text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict,
  identity_attributes jsonb not null default '{}'::jsonb,
  duplicate_of_id uuid references products(id) on delete set null
);

create table product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references products(id) on delete cascade,
  original_url text,
  storage_path text,
  public_url text,
  is_primary boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'stored', 'failed', 'missing')),
  width int,
  height int,
  created_at timestamptz not null default now(),
  perceptual_hash text
);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  title text,
  last_shown_product_ids uuid[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  status text not null default 'active' check (status in ('active', 'archived')),
  project_id uuid not null references projects(id) on delete restrict
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references conversations(id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'system', 'tool')),
  content text not null default '',
  tool_calls jsonb,
  referenced_product_ids uuid[] default '{}',
  created_at timestamptz not null default now(),
  referenced_inspiration_ids uuid[] not null default '{}'
);

create table conversation_summaries (
  conversation_id uuid primary key references conversations(id) on delete cascade,
  summary text not null default '',
  summarized_through_message_id uuid,
  updated_at timestamptz not null default now()
);

create table assistant_memory (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  value text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict
);

create table research_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('url_ingest', 'brand_research', 'topic_search')),
  input text not null,
  status text not null default 'pending' check (status in ('pending', 'running', 'complete', 'failed')),
  result jsonb,
  error text,
  conversation_id uuid references conversations(id) on delete set null,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  project_id uuid not null references projects(id) on delete restrict
);

create table pending_discoveries (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('product', 'brand')),
  source_url text,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  research_job_id uuid references research_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict
);

create table activity_log (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  entity_type text,
  entity_id uuid,
  details jsonb,
  created_at timestamptz not null default now(),
  project_id uuid references projects(id) on delete set null
);

create table memory_items (
  id uuid primary key default gen_random_uuid(),
  category text not null default 'general'
    check (category in ('brand_preference', 'style', 'material', 'budget', 'designer_preference', 'general')),
  content text not null,
  confidence text not null default 'stated' check (confidence in ('stated', 'inferred')),
  source_conversation_id uuid references conversations(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict
);

create table inspirations (
  id uuid primary key default gen_random_uuid(),
  platform text not null check (platform in ('pinterest', 'instagram', 'manufacturer', 'brand', 'other')),
  source_url text not null,
  canonical_url text,
  title text,
  description text,
  caption text,
  image_original_url text,
  image_storage_path text,
  image_public_url text,
  image_status text not null default 'pending' check (image_status in ('pending', 'stored', 'failed', 'missing')),
  tags text[] not null default '{}',
  related_brand_id uuid references brands(id) on delete set null,
  related_product_id uuid references products(id) on delete set null,
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid not null references projects(id) on delete restrict
);

-- Which products, brands and inspirations are visible in a project (owned or referenced).
create table project_products (
  project_id uuid not null references projects(id) on delete cascade,
  product_id uuid not null references products(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (project_id, product_id)
);

create table project_brands (
  project_id uuid not null references projects(id) on delete cascade,
  brand_id uuid not null references brands(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (project_id, brand_id)
);

create table project_inspirations (
  project_id uuid not null references projects(id) on delete cascade,
  inspiration_id uuid not null references inspirations(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (project_id, inspiration_id)
);

-- Batch intake runs. The link to the current brand job is added after that table exists.
create table batch_intake_runs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  status text not null default 'queued',
  input_link_count integer not null default 0,
  unique_link_count integer not null default 0,
  duplicate_link_count integer not null default 0,
  invalid_link_count integer not null default 0,
  invalid_links jsonb not null default '[]'::jsonb,
  brand_count integer not null default 0,
  completed_brand_count integer not null default 0,
  discovered_product_count integer not null default 0,
  extracted_product_count integer not null default 0,
  direct_product_count integer not null default 0,
  category_product_count integer not null default 0,
  brand_product_count integer not null default 0,
  source_overlap_product_count integer not null default 0,
  duplicate_product_count integer not null default 0,
  failed_product_count integer not null default 0,
  attention_count integer not null default 0,
  approved_product_count integer not null default 0,
  committed_product_count integer not null default 0,
  progress_message text,
  error text,
  attempt_count integer not null default 0,
  worker_token uuid,
  worker_lease_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint batch_intake_runs_status_check
    check (status in ('queued', 'processing', 'paused', 'review', 'committing', 'complete', 'partial', 'failed', 'stopped')),
  control_request text check (control_request is null or control_request in ('pause', 'stop')),
  active_stage text not null default 'queued',
  resume_stage text,
  current_brand_job_id uuid,
  last_progress_at timestamptz not null default now(),
  stall_timeout_seconds integer not null default 180 check (stall_timeout_seconds between 30 and 1800),
  deletion_requested_at timestamptz,
  extracted_entity_count integer not null default 0,
  extracted_work_count integer not null default 0,
  uncertain_classification_count integer not null default 0,
  approved_entity_count integer not null default 0,
  committed_entity_count integer not null default 0
);

create table batch_intake_brand_jobs (
  id uuid primary key default gen_random_uuid(),
  batch_intake_id uuid not null references batch_intake_runs(id) on delete cascade,
  brand_key text not null,
  brand_name text not null,
  website_url text not null,
  source_links jsonb not null default '[]'::jsonb,
  source_results jsonb not null default '{}'::jsonb,
  estimated_size integer not null default 0,
  job_order integer not null default 0,
  status text not null default 'queued',
  discovery_complete boolean not null default false,
  discovered_count integer not null default 0,
  extracted_count integer not null default 0,
  duplicate_count integer not null default 0,
  failed_count integer not null default 0,
  error text,
  attempt_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (batch_intake_id, brand_key),
  active_stage text,
  current_source_url text,
  last_progress_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  constraint batch_intake_brand_jobs_status_check
    check (status in ('queued', 'processing', 'paused', 'complete', 'partial', 'failed', 'stopped')),
  source_type text,
  classification_confidence numeric,
  classification_evidence jsonb not null default '[]'::jsonb
);

alter table batch_intake_runs
  add constraint batch_intake_runs_current_brand_job_id_fkey
  foreign key (current_brand_job_id) references batch_intake_brand_jobs(id) on delete set null;

-- Resumable import ledger for brand websites.
create table library_import_runs (
  id uuid primary key default gen_random_uuid(),
  source_url text not null,
  brand_name text,
  product_urls jsonb not null default '[]'::jsonb,
  failed_urls jsonb not null default '[]'::jsonb,
  discovery_truncated boolean not null default false,
  next_index integer not null default 0,
  processed_count integer not null default 0,
  added_count integer not null default 0,
  duplicate_count integer not null default 0,
  failed_count integer not null default 0,
  status text not null default 'ready',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  project_id uuid references projects(id) on delete set null,
  brand_id uuid references brands(id) on delete set null,
  failure_details jsonb not null default '{}'::jsonb,
  product_category_hints jsonb not null default '{}'::jsonb,
  qa_status text not null default 'not_started',
  qa_report jsonb not null default '{"checkedProductIds":[],"issues":[]}'::jsonb,
  retry_urls jsonb not null default '[]'::jsonb,
  retry_cursor integer not null default 0,
  constraint library_import_runs_status_check check (status in ('ready', 'complete', 'failed', 'partial')),
  batch_intake_id uuid references batch_intake_runs(id) on delete set null,
  batch_intake_name text,
  staged_product_data jsonb not null default '{}'::jsonb,
  control_state text not null default 'running'
    check (control_state in ('running', 'pause_requested', 'paused', 'stop_requested', 'stopped'))
);

-- Shared product library, independent of projects.
create table brand_catalogue_products (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references brands(id) on delete cascade,
  name text not null,
  slug text not null,
  source_url text,
  description text,
  images jsonb not null default '[]'::jsonb,
  primary_image_url text,
  category_id uuid references categories(id) on delete set null,
  category_name text,
  extracted_at timestamptz not null default now(),
  brand_name text,
  brand_website_url text,
  designer_name text,
  materials text,
  dimensions text,
  price_text text,
  image_storage_path text,
  image_public_url text,
  image_status text not null default 'pending' check (image_status in ('pending', 'stored', 'failed', 'missing')),
  duplicate_of_id uuid references brand_catalogue_products(id) on delete set null,
  identity_attributes jsonb not null default '{}'::jsonb,
  canonical_url text,
  origin_product_id uuid,
  batch_intake_id uuid references batch_intake_runs(id) on delete set null,
  batch_intake_name text
);

create table product_identity_sources (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references brands(id) on delete cascade,
  scope_id uuid,
  entity_kind text not null check (entity_kind in ('catalogue', 'project')),
  catalogue_product_id uuid references brand_catalogue_products(id) on delete cascade,
  product_id uuid references products(id) on delete cascade,
  source_url text not null,
  normalized_url text not null,
  variant_key text not null default '',
  source_kind text not null check (source_kind in ('source', 'canonical', 'redirect', 'alternate')),
  metadata jsonb not null default '{}'::jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  constraint product_identity_sources_entity_check check (
    (entity_kind = 'catalogue' and catalogue_product_id is not null and product_id is null)
    or (entity_kind = 'project' and product_id is not null and catalogue_product_id is null)
  )
);

create table product_identity_keys (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references brands(id) on delete cascade,
  key_type text not null,
  normalized_value text not null,
  scope_key text not null,
  entity_kind text not null check (entity_kind in ('catalogue', 'project')),
  catalogue_product_id uuid references brand_catalogue_products(id) on delete cascade,
  product_id uuid references products(id) on delete cascade,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint product_identity_keys_entity_check check (
    (entity_kind = 'catalogue' and catalogue_product_id is not null and product_id is null)
    or (entity_kind = 'project' and product_id is not null and catalogue_product_id is null)
  )
);

create table product_identity_review_queue (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references brands(id) on delete set null,
  entity_kind text not null check (entity_kind in ('catalogue', 'project')),
  entity_id uuid not null,
  candidate_entity_kind text not null check (candidate_entity_kind in ('catalogue', 'project')),
  candidate_entity_id uuid not null,
  confidence numeric(5, 4) not null check (confidence >= 0 and confidence <= 1),
  decision text not null check (decision in ('review', 'related_variant')),
  reason text not null,
  evidence jsonb not null default '[]'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected', 'merged')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (entity_id <> candidate_entity_id)
);

create table product_identity_audit_log (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid references brands(id) on delete set null,
  decision text not null check (
    decision in ('auto_merge', 'review', 'related_variant', 'distinct', 'merge_confirmed', 'merge_reversed')
  ),
  entity_kind text not null check (entity_kind in ('catalogue', 'project')),
  entity_id uuid not null,
  candidate_entity_kind text not null check (candidate_entity_kind in ('catalogue', 'project')),
  candidate_entity_id uuid not null,
  confidence numeric(5, 4) not null check (confidence >= 0 and confidence <= 1),
  reason text not null,
  evidence jsonb not null default '[]'::jsonb,
  source_context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table project_presentation_items (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects(id) on delete cascade,
  item_type text not null check (item_type in ('product', 'catalogue_product', 'inspiration')),
  product_id uuid references products(id) on delete cascade,
  catalogue_product_id uuid references brand_catalogue_products(id) on delete cascade,
  inspiration_id uuid references inspirations(id) on delete cascade,
  name text not null,
  brand_name text,
  category_name text,
  source_url text,
  image_url text,
  details jsonb not null default '{}'::jsonb,
  section_order integer not null default 0,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (item_type = 'product' and product_id is not null and catalogue_product_id is null and inspiration_id is null) or
    (item_type = 'catalogue_product' and product_id is null and catalogue_product_id is not null and inspiration_id is null) or
    (item_type = 'inspiration' and product_id is null and catalogue_product_id is null and inspiration_id is not null)
  ),
  notes text not null default ''
);

create table batch_intake_items (
  id uuid primary key default gen_random_uuid(),
  batch_intake_id uuid not null references batch_intake_runs(id) on delete cascade,
  brand_job_id uuid not null references batch_intake_brand_jobs(id) on delete cascade,
  identity_key text not null,
  source_url text not null,
  canonical_url text,
  source_kinds text[] not null default '{}',
  category_hints jsonb not null default '[]'::jsonb,
  status text not null default 'queued',
  extracted_data jsonb,
  duplicate_of_catalogue_product_id uuid references brand_catalogue_products(id) on delete set null,
  needs_attention boolean not null default false,
  attention_reasons jsonb not null default '[]'::jsonb,
  error text,
  attempt_count integer not null default 0,
  approved boolean not null default false,
  catalogue_product_id uuid references brand_catalogue_products(id) on delete set null,
  project_product_id uuid references products(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (batch_intake_id, identity_key),
  brand_import_run_id uuid references library_import_runs(id) on delete set null,
  transfer_status text check (transfer_status is null or transfer_status in ('queued', 'processing', 'completed', 'failed')),
  transfer_attempt_count integer not null default 0,
  transfer_started_at timestamptz,
  transferred_at timestamptz,
  transfer_error text,
  constraint batch_intake_items_status_check
    check (status in ('queued', 'extracting', 'extracted', 'duplicate', 'failed', 'committed', 'stopped')),
  source_type text,
  classification_confidence numeric,
  classification_evidence jsonb not null default '[]'::jsonb,
  transfer_route text not null default 'brand_import'
    check (transfer_route in ('brand_import', 'global_catalogue')),
  reviewed_at timestamptz
);

create table batch_intake_diagnostics (
  id uuid primary key default gen_random_uuid(),
  batch_intake_id uuid not null references batch_intake_runs(id) on delete cascade,
  brand_job_id uuid references batch_intake_brand_jobs(id) on delete set null,
  item_id uuid references batch_intake_items(id) on delete set null,
  source_url text,
  stage text not null,
  status text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer,
  retry_count integer not null default 0,
  progress jsonb not null default '{}'::jsonb,
  error text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  event_key uuid not null default gen_random_uuid()
);

create table creative_entities (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in (
    'designer', 'artist_artisan', 'workshop', 'association', 'directory',
    'gallery_curator', 'marketplace'
  )),
  name text not null,
  profile text,
  location text,
  discipline text,
  materials jsonb not null default '[]'::jsonb,
  website_url text,
  source_url text not null,
  canonical_url text,
  image_urls jsonb not null default '[]'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (entity_type, source_url)
);

create table creative_entity_projects (
  entity_id uuid not null references creative_entities(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (entity_id, project_id)
);

create table creative_entity_relationships (
  id uuid primary key default gen_random_uuid(),
  from_entity_id uuid not null references creative_entities(id) on delete cascade,
  to_entity_id uuid not null references creative_entities(id) on delete cascade,
  relationship_type text not null check (relationship_type in (
    'member_of', 'represented_by', 'curated_by', 'part_of', 'associated_with'
  )),
  source_url text,
  created_at timestamptz not null default now(),
  unique (from_entity_id, to_entity_id, relationship_type)
);

create table creative_entity_works (
  entity_id uuid not null references creative_entities(id) on delete cascade,
  catalogue_product_id uuid not null references brand_catalogue_products(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  relationship_type text not null check (relationship_type in ('created_by', 'designed_by', 'crafted_by')),
  source_url text,
  created_at timestamptz not null default now(),
  primary key (entity_id, catalogue_product_id, project_id)
);

create table batch_intake_entities (
  id uuid primary key default gen_random_uuid(),
  batch_intake_id uuid not null references batch_intake_runs(id) on delete cascade,
  brand_job_id uuid not null references batch_intake_brand_jobs(id) on delete cascade,
  entity_type text not null check (entity_type in (
    'designer', 'artist_artisan', 'workshop', 'association', 'directory',
    'gallery_curator', 'marketplace', 'unknown'
  )),
  name text not null,
  profile text,
  location text,
  discipline text,
  materials jsonb not null default '[]'::jsonb,
  website_url text,
  source_url text not null,
  canonical_url text,
  image_urls jsonb not null default '[]'::jsonb,
  parent_source_url text,
  relationship_type text check (relationship_type in (
    'member_of', 'represented_by', 'curated_by', 'part_of', 'associated_with'
  )),
  classification_confidence numeric not null default 0,
  classification_evidence jsonb not null default '[]'::jsonb,
  status text not null default 'extracted',
  approved boolean not null default false,
  creative_entity_id uuid references creative_entities(id) on delete set null,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (batch_intake_id, entity_type, source_url),
  reviewed_at timestamptz,
  constraint batch_intake_entities_status_check
    check (status in ('extracted', 'duplicate', 'uncertain', 'failed', 'ignored', 'committed'))
);

-- ===========================================================================
-- 4. Indexes
-- ===========================================================================
create index projects_status_idx on projects (status, updated_at desc);

create index brands_name_trgm_idx on brands using gin (name gin_trgm_ops);
create index brands_project_idx on brands (project_id);
create unique index brands_project_slug_idx on brands (project_id, slug);

create index products_brand_idx on products (brand_id);
create index products_category_idx on products (category_id);
create index products_name_trgm_idx on products using gin (name gin_trgm_ops);
create index products_search_text_trgm_idx on products using gin (search_text gin_trgm_ops);
create index products_status_idx on products (status);
create index products_project_idx on products (project_id);
create unique index products_project_canonical_url_idx on products (project_id, canonical_url) where canonical_url is not null;
create index products_identity_attributes_gin_idx on products using gin (identity_attributes);

create index product_images_product_idx on product_images (product_id);
create unique index product_images_primary_unique on product_images (product_id) where is_primary;

create index conversations_status_idx on conversations (status, updated_at desc);
create index conversations_title_trgm_idx on conversations using gin (title gin_trgm_ops);
create index conversations_project_idx on conversations (project_id, status, updated_at desc);
create index messages_conversation_idx on messages (conversation_id, created_at);
create index conversation_summaries_trgm_idx on conversation_summaries using gin (summary gin_trgm_ops);

create index assistant_memory_project_idx on assistant_memory (project_id);
create unique index assistant_memory_project_key_idx on assistant_memory (project_id, key);
create index research_jobs_project_idx on research_jobs (project_id);
create index pending_discoveries_project_idx on pending_discoveries (project_id);
create index activity_log_created_idx on activity_log (created_at desc);
create index activity_log_project_idx on activity_log (project_id);

create index memory_items_content_trgm_idx on memory_items using gin (content gin_trgm_ops);
create index memory_items_category_idx on memory_items (category);
create index memory_items_project_idx on memory_items (project_id);

create index inspirations_title_trgm_idx on inspirations using gin (title gin_trgm_ops);
create index inspirations_platform_idx on inspirations (platform, status);
create index inspirations_tags_idx on inspirations using gin (tags);
create index inspirations_project_idx on inspirations (project_id, status);
create unique index inspirations_project_canonical_url_idx on inspirations (project_id, canonical_url) where canonical_url is not null;

create index project_products_product_idx on project_products (product_id);
create index project_brands_brand_idx on project_brands (brand_id);
create index project_inspirations_inspiration_id_idx on project_inspirations (inspiration_id);
create index project_inspirations_project_id_idx on project_inspirations (project_id);

create unique index brand_catalogue_products_source_url_idx on brand_catalogue_products (source_url);
create index brand_catalogue_products_brand_idx on brand_catalogue_products (brand_id);
create index brand_catalogue_products_brand_name_idx on brand_catalogue_products (lower(brand_name));
create index brand_catalogue_products_category_idx on brand_catalogue_products (category_id);
create index brand_catalogue_products_duplicate_of_idx on brand_catalogue_products (duplicate_of_id) where duplicate_of_id is not null;
create index brand_catalogue_products_identity_attributes_gin_idx on brand_catalogue_products using gin (identity_attributes);
create unique index brand_catalogue_products_origin_product_idx on brand_catalogue_products (origin_product_id);
create index brand_catalogue_products_active_page_idx on brand_catalogue_products (brand_id, name, id) where duplicate_of_id is null;
create index brand_catalogue_products_active_category_page_idx on brand_catalogue_products (brand_id, category_name, name, id) where duplicate_of_id is null;
create index brand_catalogue_products_active_name_search_idx on brand_catalogue_products using gin (name gin_trgm_ops) where duplicate_of_id is null;
create index brand_catalogue_products_batch_idx on brand_catalogue_products (batch_intake_id, brand_id);

create index library_import_runs_updated_idx on library_import_runs (updated_at desc);
create index library_import_runs_project_updated_idx on library_import_runs (project_id, updated_at desc);
create index library_import_runs_batch_idx on library_import_runs (batch_intake_id, created_at desc);

create unique index product_identity_sources_url_idx
  on product_identity_sources (
    entity_kind,
    coalesce(scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(brand_id, '00000000-0000-0000-0000-000000000000'::uuid),
    normalized_url,
    variant_key
  );
create index product_identity_sources_catalogue_product_idx on product_identity_sources (catalogue_product_id) where catalogue_product_id is not null;
create index product_identity_sources_project_product_idx on product_identity_sources (product_id) where product_id is not null;

create unique index product_identity_keys_value_idx on product_identity_keys (entity_kind, key_type, scope_key, normalized_value);
create index product_identity_keys_catalogue_product_idx on product_identity_keys (catalogue_product_id) where catalogue_product_id is not null;
create index product_identity_keys_project_product_idx on product_identity_keys (product_id) where product_id is not null;

create unique index product_identity_review_queue_pending_idx
  on product_identity_review_queue (
    entity_kind,
    least(entity_id, candidate_entity_id),
    greatest(entity_id, candidate_entity_id)
  ) where status = 'pending';
create index product_identity_review_queue_status_idx on product_identity_review_queue (status, created_at desc);
create index product_identity_audit_log_entities_idx on product_identity_audit_log (entity_kind, entity_id, created_at desc);

create unique index project_presentation_product_unique on project_presentation_items (project_id, product_id) where product_id is not null;
create unique index project_presentation_catalogue_product_unique on project_presentation_items (project_id, catalogue_product_id) where catalogue_product_id is not null;
create unique index project_presentation_inspiration_unique on project_presentation_items (project_id, inspiration_id) where inspiration_id is not null;
create index project_presentation_order_idx on project_presentation_items (project_id, section_order, sort_order);

create index batch_intake_runs_project_updated_idx on batch_intake_runs (project_id, updated_at desc);
create index batch_intake_runs_pending_deletion_idx on batch_intake_runs (worker_lease_at) where deletion_requested_at is not null;
create index batch_intake_brand_jobs_order_idx on batch_intake_brand_jobs (batch_intake_id, job_order);
create index batch_intake_items_page_idx on batch_intake_items (batch_intake_id, status, created_at desc);
create index batch_intake_items_brand_idx on batch_intake_items (brand_job_id, status, created_at);
create index batch_intake_items_import_run_idx on batch_intake_items (brand_import_run_id) where brand_import_run_id is not null;
create index batch_intake_diagnostics_run_time_idx on batch_intake_diagnostics (batch_intake_id, created_at desc);
create index batch_intake_diagnostics_brand_stage_idx on batch_intake_diagnostics (brand_job_id, stage, status, created_at desc);
create index batch_intake_diagnostics_run_filters_idx on batch_intake_diagnostics (batch_intake_id, brand_job_id, stage, status, created_at desc);
create unique index batch_intake_diagnostics_event_key_idx on batch_intake_diagnostics (event_key);
create index batch_intake_entities_page_idx on batch_intake_entities (batch_intake_id, status, created_at);
create index batch_intake_entities_job_idx on batch_intake_entities (brand_job_id, status, created_at);

create index creative_entities_type_name_idx on creative_entities (entity_type, lower(name));
create index creative_entities_source_idx on creative_entities (source_url);

-- ===========================================================================
-- 5. Triggers
-- ===========================================================================
create trigger projects_set_updated_at before update on projects
  for each row execute function set_updated_at();
create trigger brands_set_updated_at before update on brands
  for each row execute function set_updated_at();
create trigger products_set_updated_at before update on products
  for each row execute function set_updated_at();
create trigger conversations_set_updated_at before update on conversations
  for each row execute function set_updated_at();
create trigger memory_items_set_updated_at before update on memory_items
  for each row execute function set_updated_at();
create trigger inspirations_set_updated_at before update on inspirations
  for each row execute function set_updated_at();
create trigger project_presentation_items_set_updated_at before update on project_presentation_items
  for each row execute function set_updated_at();
create trigger batch_intake_runs_updated_at before update on batch_intake_runs
  for each row execute function set_batch_intake_updated_at();
create trigger batch_intake_brand_jobs_updated_at before update on batch_intake_brand_jobs
  for each row execute function set_batch_intake_updated_at();
create trigger batch_intake_items_updated_at before update on batch_intake_items
  for each row execute function set_batch_intake_updated_at();
create trigger creative_entities_updated_at before update on creative_entities
  for each row execute function set_batch_intake_updated_at();
create trigger batch_intake_entities_updated_at before update on batch_intake_entities
  for each row execute function set_batch_intake_updated_at();

-- ===========================================================================
-- 6. Query functions
-- ===========================================================================

-- Duplicate detection, limited to records visible in the project.
create function find_similar_products(
  p_project_id uuid,
  p_name text,
  p_brand_id uuid default null,
  p_threshold float default 0.45
)
returns table (id uuid, name text, similarity float)
language sql stable as $$
  select p.id, p.name, similarity(p.name, p_name) as similarity
  from products p
  join project_products pp on pp.product_id = p.id and pp.project_id = p_project_id
  where (p_brand_id is null or p.brand_id = p_brand_id)
    and similarity(p.name, p_name) > p_threshold
  order by similarity desc
  limit 5;
$$;

create function find_similar_brands(
  p_project_id uuid,
  p_name text,
  p_threshold float default 0.6
)
returns table (id uuid, name text, similarity float)
language sql stable as $$
  select b.id, b.name, similarity(b.name, p_name) as similarity
  from brands b
  join project_brands pb on pb.brand_id = b.id and pb.project_id = p_project_id
  where similarity(b.name, p_name) > p_threshold
  order by similarity desc
  limit 5;
$$;

create function search_conversation_summaries(
  p_project_id uuid,
  p_query text,
  p_exclude_id uuid default null,
  p_threshold float default 0.12
)
returns table (conversation_id uuid, title text, summary text, similarity float)
language sql stable as $$
  select cs.conversation_id, c.title, cs.summary, similarity(cs.summary, p_query) as similarity
  from conversation_summaries cs
  join conversations c on c.id = cs.conversation_id
  where c.project_id = p_project_id
    and (p_exclude_id is null or cs.conversation_id <> p_exclude_id)
    and cs.summary <> ''
    and similarity(cs.summary, p_query) > p_threshold
  order by similarity desc
  limit 3;
$$;

create function search_memory_items(
  p_project_id uuid,
  p_query text,
  p_threshold float default 0.08
)
returns table (id uuid, category text, content text, similarity float)
language sql stable as $$
  select id, category, content, similarity(content, p_query) as similarity
  from memory_items
  where project_id = p_project_id
    and similarity(content, p_query) > p_threshold
  order by similarity desc
  limit 8;
$$;

create function brands_with_counts_for_project(p_project_id uuid)
returns table (
  id uuid, name text, slug text, website_url text, description text, country text,
  logo_url text, status text, created_at timestamptz, updated_at timestamptz,
  product_count bigint, is_owner boolean
)
language sql stable as $$
  select b.id, b.name, b.slug, b.website_url, b.description, b.country,
    b.logo_url, b.status, b.created_at, b.updated_at,
    count(pp2.product_id) filter (where p.status = 'published') as product_count,
    (b.project_id = p_project_id) as is_owner
  from brands b
  join project_brands pb on pb.brand_id = b.id and pb.project_id = p_project_id
  left join products p on p.brand_id = b.id
  left join project_products pp2 on pp2.product_id = p.id and pp2.project_id = p_project_id
  where b.status = 'active'
  group by b.id;
$$;

create function categories_with_counts_for_project(p_project_id uuid)
returns table (
  id uuid, name text, slug text, parent_id uuid, sort_order int, created_at timestamptz,
  product_count bigint
)
language sql stable as $$
  select c.id, c.name, c.slug, c.parent_id, c.sort_order, c.created_at,
    count(pp.product_id) filter (where p.status = 'published') as product_count
  from categories c
  left join products p on p.category_id = c.id
  left join project_products pp on pp.product_id = p.id and pp.project_id = p_project_id
  group by c.id
  order by c.sort_order;
$$;

create function project_stats(p_project_id uuid)
returns table (
  product_count bigint,
  brand_count bigint,
  inspiration_count bigint,
  conversation_count bigint,
  last_activity timestamptz
)
language sql stable as $$
  select
    (select count(*) from project_products pp join products p on p.id = pp.product_id
       where pp.project_id = p_project_id and p.status = 'published') as product_count,
    (select count(*) from project_brands pb join brands b on b.id = pb.brand_id
       where pb.project_id = p_project_id and b.status = 'active') as brand_count,
    (select count(*) from project_inspirations pi join inspirations i on i.id = pi.inspiration_id
       where pi.project_id = p_project_id and i.status = 'active') as inspiration_count,
    (select count(*) from conversations where project_id = p_project_id and status = 'active') as conversation_count,
    (select max(x.ts) from (
       select updated_at as ts from conversations where project_id = p_project_id
       union all
       select updated_at as ts from products p join project_products pp on pp.product_id = p.id where pp.project_id = p_project_id
       union all
       select i.created_at as ts from inspirations i join project_inspirations pi on pi.inspiration_id = i.id where pi.project_id = p_project_id
     ) x) as last_activity;
$$;

create function add_project_presentation_items(p_project_id uuid, p_items jsonb)
returns table (added integer, duplicates integer)
language plpgsql
as $$
declare
  inserted_count integer;
  requested_count integer;
begin
  requested_count := jsonb_array_length(p_items);
  insert into project_presentation_items (
    project_id, item_type, product_id, catalogue_product_id, inspiration_id,
    name, brand_name, category_name, source_url, image_url, details,
    section_order, sort_order
  )
  select
    p_project_id,
    rows.item_type,
    rows.product_id,
    rows.catalogue_product_id,
    rows.inspiration_id,
    rows.name,
    rows.brand_name,
    rows.category_name,
    rows.source_url,
    rows.image_url,
    coalesce(rows.details, '{}'::jsonb),
    coalesce(rows.section_order, 0),
    coalesce(rows.sort_order, 0)
  from jsonb_to_recordset(p_items) as rows(
    item_type text,
    product_id uuid,
    catalogue_product_id uuid,
    inspiration_id uuid,
    name text,
    brand_name text,
    category_name text,
    source_url text,
    image_url text,
    details jsonb,
    section_order integer,
    sort_order integer
  )
  on conflict do nothing;
  get diagnostics inserted_count = row_count;
  return query select inserted_count, requested_count - inserted_count;
end;
$$;

create function apply_brand_catalogue_reconciliation(
  p_project_id uuid,
  p_category_changes jsonb default '[]'::jsonb,
  p_duplicate_links jsonb default '[]'::jsonb,
  p_restore_ids uuid[] default '{}'::uuid[]
)
returns jsonb
language plpgsql
security invoker
as $$
declare
  expected_categories integer;
  expected_duplicates integer;
  expected_restores integer;
  updated_categories integer := 0;
  archived_duplicates integer := 0;
  restored_duplicates integer := 0;
begin
  if jsonb_typeof(p_category_changes) <> 'array'
    or jsonb_typeof(p_duplicate_links) <> 'array' then
    raise exception 'Reconciliation changes must be JSON arrays.';
  end if;

  expected_categories := jsonb_array_length(p_category_changes);
  expected_duplicates := jsonb_array_length(p_duplicate_links);
  expected_restores := coalesce(array_length(p_restore_ids, 1), 0);

  if exists (
    select 1
    from jsonb_to_recordset(p_duplicate_links) as link(duplicate_id uuid, canonical_id uuid)
    where link.duplicate_id = link.canonical_id
      or exists (
        select 1
        from jsonb_to_recordset(p_duplicate_links) as other_link(duplicate_id uuid, canonical_id uuid)
        where other_link.duplicate_id = link.canonical_id
      )
  ) then
    raise exception 'Duplicate links cannot create self-links or chains.';
  end if;

  update brand_catalogue_products as product
  set category_name = change.category_name,
      category_id = change.category_id
  from jsonb_to_recordset(p_category_changes) as change(
    id uuid,
    category_name text,
    category_id uuid
  )
  where product.id = change.id
    and exists (
      select 1 from brands
      where brands.id = product.brand_id and brands.project_id = p_project_id
    );
  get diagnostics updated_categories = row_count;
  if updated_categories <> expected_categories then
    raise exception 'One or more category corrections no longer match this project.';
  end if;

  update brand_catalogue_products as duplicate
  set duplicate_of_id = link.canonical_id
  from jsonb_to_recordset(p_duplicate_links) as link(duplicate_id uuid, canonical_id uuid)
  where duplicate.id = link.duplicate_id
    and duplicate.duplicate_of_id is null
    and duplicate.id <> link.canonical_id
    and exists (
      select 1
      from brands
      join brand_catalogue_products as canonical
        on canonical.id = link.canonical_id
       and canonical.brand_id = duplicate.brand_id
       and canonical.duplicate_of_id is null
       and not exists (
         select 1
         from brand_catalogue_products as child
         where child.duplicate_of_id = canonical.id
       )
      where brands.id = duplicate.brand_id
        and brands.project_id = p_project_id
    );
  get diagnostics archived_duplicates = row_count;
  if archived_duplicates <> expected_duplicates then
    raise exception 'One or more duplicate records no longer match this project.';
  end if;

  if expected_restores > 0 then
    update brand_catalogue_products as product
    set duplicate_of_id = null
    where product.id = any(p_restore_ids)
      and product.duplicate_of_id is not null
      and exists (
        select 1 from brands
        where brands.id = product.brand_id and brands.project_id = p_project_id
      );
    get diagnostics restored_duplicates = row_count;
    if restored_duplicates <> expected_restores then
      raise exception 'One or more archived records could not be restored.';
    end if;
  end if;

  return jsonb_build_object(
    'updatedCategories', updated_categories,
    'archivedDuplicates', archived_duplicates,
    'restoredDuplicates', restored_duplicates
  );
end;
$$;

revoke all on function apply_brand_catalogue_reconciliation(uuid, jsonb, jsonb, uuid[]) from public;
grant execute on function apply_brand_catalogue_reconciliation(uuid, jsonb, jsonb, uuid[]) to service_role;

create function register_product_identity_sources(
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

revoke all on function register_product_identity_sources(text, uuid, uuid, uuid, jsonb, jsonb) from public;
grant execute on function register_product_identity_sources(text, uuid, uuid, uuid, jsonb, jsonb) to service_role;

-- ===========================================================================
-- 7. Row level security
-- No policies except categories, so only the server (service role) can read or write.
-- ===========================================================================
alter table projects enable row level security;
alter table brands enable row level security;
alter table designers enable row level security;
alter table categories enable row level security;
alter table products enable row level security;
alter table product_images enable row level security;
alter table conversations enable row level security;
alter table messages enable row level security;
alter table conversation_summaries enable row level security;
alter table assistant_memory enable row level security;
alter table research_jobs enable row level security;
alter table pending_discoveries enable row level security;
alter table activity_log enable row level security;
alter table memory_items enable row level security;
alter table inspirations enable row level security;
alter table project_products enable row level security;
alter table project_brands enable row level security;
alter table project_inspirations enable row level security;
alter table brand_catalogue_products enable row level security;
alter table library_import_runs enable row level security;
alter table product_identity_sources enable row level security;
alter table product_identity_keys enable row level security;
alter table product_identity_review_queue enable row level security;
alter table product_identity_audit_log enable row level security;
alter table project_presentation_items enable row level security;
alter table batch_intake_runs enable row level security;
alter table batch_intake_brand_jobs enable row level security;
alter table batch_intake_items enable row level security;
alter table batch_intake_diagnostics enable row level security;
alter table batch_intake_entities enable row level security;
alter table creative_entities enable row level security;
alter table creative_entity_projects enable row level security;
alter table creative_entity_relationships enable row level security;
alter table creative_entity_works enable row level security;

create policy categories_public_read on categories for select using (true);

-- ===========================================================================
-- 8. Server access
-- Stated explicitly so the app works even if the new project does not grant
-- table access to the API roles by default.
-- ===========================================================================
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
grant select on categories to anon, authenticated;

-- ===========================================================================
-- 9. Storage: public bucket for saved product and inspiration images.
-- Only the server can write; anyone can read.
-- ===========================================================================
insert into storage.buckets (id, name, public)
values ('product-images', 'product-images', true)
on conflict (id) do nothing;

drop policy if exists "Public read product-images" on storage.objects;
create policy "Public read product-images"
  on storage.objects for select
  using (bucket_id = 'product-images');

-- ===========================================================================
-- 10. Starting data
-- ===========================================================================
insert into categories (name, slug, sort_order) values
  ('Sofas', 'sofas', 10),
  ('Armchairs', 'armchairs', 20),
  ('Lounge Chairs', 'lounge-chairs', 30),
  ('Dining Chairs', 'dining-chairs', 40),
  ('Desks', 'desks', 45),
  ('Tables', 'tables', 50),
  ('Dining Tables', 'dining-tables', 52),
  ('Consoles', 'consoles', 54),
  ('Coffee Tables', 'coffee-tables', 60),
  ('Side Tables', 'side-tables', 70),
  ('Beds', 'beds', 80),
  ('Lighting', 'lighting', 90),
  ('Accessories', 'accessories', 100),
  ('Rugs', 'rugs', 110),
  ('Storage', 'storage', 120),
  ('Outdoor', 'outdoor', 130),
  ('Other', 'other', 999);

insert into projects (name, description)
values ('Default Project', 'Starter workspace.');

commit;

-- ============================================================
-- CLOUDNEST - Storage Provider Connections
-- Add-on to the existing storage_providers table.
-- Run this against your PostgreSQL database.
-- ============================================================

-- If storage_providers doesn't exist yet, create it.
-- If it already exists from the Emergent build, ALTER instead
-- (see ALTER statements below).
create table if not exists storage_providers (
  id              uuid primary key default gen_random_uuid(),
  provider_type   text not null check (provider_type in ('mega', 'google_drive')),
  label           text not null,              -- e.g. "MEGA (Personal)"
  status          text not null default 'disconnected'
                   check (status in ('disconnected', 'connected', 'error', 'reauth_required')),

  -- MEGA: email + password (encrypted at rest, see note below)
  mega_email      text,
  mega_password_enc text,                     -- encrypted, never store plaintext

  -- Google Drive: OAuth tokens
  google_access_token  text,
  google_refresh_token text,
  google_token_expiry  timestamptz,
  google_account_email text,

  -- Usage tracking (refreshed periodically via background job)
  total_bytes     bigint not null default 0,
  used_bytes      bigint not null default 0,
  last_synced_at  timestamptz,

  added_by        uuid references users(id),
  created_at      timestamptz default now(),
  updated_at      timestamptz default now()
);

create index if not exists idx_storage_providers_type on storage_providers(provider_type);
create index if not exists idx_storage_providers_status on storage_providers(status);

-- Required for "on conflict (google_account_email)" upsert in the
-- Google OAuth callback route
create unique index if not exists idx_storage_providers_google_email
  on storage_providers(google_account_email)
  where google_account_email is not null;

-- ============================================================
-- IF TABLE ALREADY EXISTS FROM EMERGENT BUILD, run these instead:
-- ============================================================
-- alter table storage_providers add column if not exists status text not null default 'disconnected';
-- alter table storage_providers add column if not exists mega_email text;
-- alter table storage_providers add column if not exists mega_password_enc text;
-- alter table storage_providers add column if not exists google_access_token text;
-- alter table storage_providers add column if not exists google_refresh_token text;
-- alter table storage_providers add column if not exists google_token_expiry timestamptz;
-- alter table storage_providers add column if not exists google_account_email text;
-- alter table storage_providers add column if not exists last_synced_at timestamptz;

-- ============================================================
-- SECURITY NOTE
-- ============================================================
-- mega_password_enc and google tokens must be encrypted using a
-- server-side secret (e.g. AES-256-GCM with a key from env vars,
-- NOT stored in the database). The Node.js code in encryption.js
-- handles this. Never expose this table to the Flutter app directly -
-- only the backend API should read/write it, and only return
-- safe fields (label, status, used_bytes, total_bytes, account_email)
-- to the client.

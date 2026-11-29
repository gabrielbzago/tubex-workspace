alter table public.achievement_preferences
  add column if not exists marketing_enabled boolean not null default false;

alter table public.users
  add column if not exists subscribed_at timestamptz,
  add column if not exists canceled_at timestamptz,
  add column if not exists cancel_reason text,
  add column if not exists cancel_comment text;

comment on column public.achievement_preferences.marketing_enabled is
  'Explicit opt-in for TubeX promotional emails and announcements.';

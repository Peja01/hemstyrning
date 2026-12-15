-- Förslagschatt: Petter skriver ändringsförslag i appen, Claude läser och svarar.
create table if not exists hem.chat (
  id bigserial primary key,
  ts timestamptz not null default now(),
  author text not null check (author in ('user', 'claude')),
  text text not null check (length(text) between 1 and 4000),
  user_id uuid references auth.users (id) on delete set null,
  -- Status för användarens förslag: ny -> läst -> pågår -> klar/avböjd
  status text check (status in ('ny', 'läst', 'pågår', 'klar', 'avböjd')),
  link text                               -- t.ex. länk till pull request
);
create index if not exists chat_ts on hem.chat (ts desc);
create index if not exists chat_new on hem.chat (id) where status = 'ny';

alter table hem.chat enable row level security;
revoke all on hem.chat from public, anon, authenticated;

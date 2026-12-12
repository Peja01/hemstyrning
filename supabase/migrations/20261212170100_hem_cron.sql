-- Schemalagda jobb för hemstyrningen. Byt projekt-URL om schemat flyttas till ett annat projekt.
select cron.schedule('hem-tick', '* * * * *', $$
  select net.http_post(
    url := 'https://szybbwwqvunxyfzeehku.supabase.co/functions/v1/hem-tick',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-hem-key', (select decrypted_secret from vault.decrypted_secrets where name = 'hem_cron_key')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);
select cron.schedule('hem-prune', '17 3 * * *', $$ select hem.prune(); $$);

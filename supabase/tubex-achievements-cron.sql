-- TubeX: checa os marcos de todos os canais a cada 15 minutos.
-- Rode UMA vez no SQL Editor do Supabase, DEPOIS do deploy do site.
-- Funciona em qualquer plano da Vercel (no plano Hobby, o cron da Vercel só roda 1x por dia).
--
-- Antes de rodar: troque COLE_AQUI_O_CRON_SECRET pelo valor de CRON_SECRET da Vercel
-- (projeto tubex-workspace > Settings > Environment Variables). Não salve o valor neste arquivo.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
declare
  v_secret text := 'COLE_AQUI_O_CRON_SECRET';
  v_id uuid;
begin
  if v_secret like 'COLE_AQUI%' then
    raise exception 'Troque COLE_AQUI_O_CRON_SECRET pelo valor de CRON_SECRET da Vercel.';
  end if;
  select id into v_id from vault.secrets where name = 'tubex_cron_secret';
  if v_id is null then
    perform vault.create_secret(v_secret, 'tubex_cron_secret');
  else
    perform vault.update_secret(v_id, v_secret);
  end if;
end $$;

-- Rodar de novo só substitui o agendamento com o mesmo nome.
select cron.schedule('tubex-achievements-check', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://tubexai.com.br/api/achievements/check',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'tubex_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);

-- Conferir o resultado depois de 15 minutos (status_code 200 = certo):
-- select created, status_code, left(content, 400) from net._http_response order by created desc limit 5;
-- Desligar:
-- select cron.unschedule('tubex-achievements-check');

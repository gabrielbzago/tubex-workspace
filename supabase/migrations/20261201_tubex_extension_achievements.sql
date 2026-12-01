-- TubeX 4.4.46: conquistas da extensão no MESMO banco das conquistas do site.
-- Rode uma vez no SQL Editor do Supabase (depois de 20261125_tubex_creator_achievements.sql).

-- 1) Novas conquistas no catálogo (aparecem também na aba Conquistas do site).
--    weekly_top_pct_inv = 100 - "top X%" (maior é melhor). Ex.: top 25% => 75.
insert into public.achievement_catalog(code,title,description,category,metric,threshold,tier,points,importance)
values
('week_top_50','Top 50% da semana','Suas views da semana ficaram acima da metade dos canais da sua faixa de inscritos acompanhados pelo TubeX.','weekly','weekly_top_pct_inv',50,'bronze',30,'standard'),
('week_top_25','Top 25% da semana','Suas views da semana ficaram entre as 25% maiores da sua faixa de inscritos.','weekly','weekly_top_pct_inv',75,'silver',60,'important'),
('week_top_10','Top 10% da semana','Suas views da semana ficaram entre as 10% maiores da sua faixa de inscritos.','weekly','weekly_top_pct_inv',90,'gold',120,'important'),
('week_top_1','Top 1% da semana','Suas views da semana ficaram no 1% mais alto da sua faixa de inscritos.','weekly','weekly_top_pct_inv',99,'platinum',300,'important'),
('audit_70','Auditoria nota B','Seu canal passou de 70 pontos na Auditoria TubeX.','audit','channel_audit_score',70,'bronze',25,'standard'),
('audit_85','Auditoria nota A','Seu canal passou de 85 pontos na Auditoria TubeX.','audit','channel_audit_score',85,'gold',80,'important'),
('audit_95','Auditoria nota A+','Seu canal passou de 95 pontos na Auditoria TubeX.','audit','channel_audit_score',95,'platinum',150,'important')
on conflict(code) do update set title=excluded.title,description=excluded.description,category=excluded.category,metric=excluded.metric,threshold=excluded.threshold,tier=excluded.tier,points=excluded.points,importance=excluded.importance,active=true;

-- 2) Busca do usuário do Auth pelo e-mail (a extensão se identifica pelo token Google).
--    Só o service role pode chamar.
create or replace function public.tubex_auth_user_id_by_email(p_email text)
returns uuid
language sql
security definer
set search_path = auth, public
as $$
  select id from auth.users where lower(email) = lower(trim(p_email)) order by created_at limit 1;
$$;
revoke all on function public.tubex_auth_user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.tubex_auth_user_id_by_email(text) to service_role;

-- 3) Índice para a comparação semanal (snapshot por dia e faixa de inscritos).
create index if not exists tubex_channel_view_snapshots_date_subs_idx on public.tubex_channel_view_snapshots(snapshot_date, subscriber_count);

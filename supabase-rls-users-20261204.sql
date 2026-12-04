-- =====================================================================================
-- TubeX: travar a tabela public.users para o navegador (chave anon / usuário logado)
-- 2026-12-04
--
-- Rode no Supabase: SQL Editor. Rode UM BLOCO POR VEZ, na ordem.
--
-- POR QUÊ: hoje as roles "anon" (qualquer visitante, sem login) e "authenticated"
-- (qualquer pessoa logada) têm UPDATE em todas as colunas de public.users. Pela API
-- pública do Supabase, qualquer um poderia trocar plan, role, status, saldo de afiliado,
-- stripe_* etc.
--
-- O QUE CONTINUA FUNCIONANDO: o site (rotas /api) e o backend da extensão gravam com a
-- chave service_role, que ignora GRANT de anon/authenticated e ignora RLS. Auditoria:
-- nenhum código grava em users com a chave anon depois desta mudança no site
-- (o salvamento de CPF/PIX agora vai por /api/affiliate/pix).
--
-- O QUE O NAVEGADOR AINDA FAZ: o painel (components/dashboard-layout.tsx) LÊ a própria
-- linha de users com a chave pública. Por isso mantemos SELECT para "authenticated",
-- mas só da própria linha (política RLS abaixo). "anon" perde tudo.
-- =====================================================================================


-- -------------------------------------------------------------------------------------
-- A) CONFERÊNCIA ANTES (só leitura). Anote o resultado.
-- -------------------------------------------------------------------------------------
-- Políticas RLS que já existem na tabela users:
select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename = 'users';

-- RLS está ligado? (true = ligado)
select relrowsecurity from pg_class where oid = 'public.users'::regclass;

-- Privilégios atuais de anon/authenticated (tabela inteira):
select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'users'
  and grantee in ('anon', 'authenticated')
order by grantee, privilege_type;


-- -------------------------------------------------------------------------------------
-- B) CORREÇÃO
-- -------------------------------------------------------------------------------------
begin;

-- Tira TUDO de anon e authenticated (insert, update, delete, truncate, select,
-- references, trigger). Revogar na tabela também tira os privilégios por coluna.
revoke all on table public.users from anon, authenticated;

-- Devolve só a LEITURA para quem está logado (o painel usa). Visitante sem login: nada.
grant select on table public.users to authenticated;

-- Liga o RLS: sem política, ninguém (fora service_role) vê nenhuma linha.
alter table public.users enable row level security;

-- Política: a pessoa logada só enxerga a PRÓPRIA linha (pelo id do login ou pelo
-- e-mail do login). Antes, se o RLS estava desligado, qualquer logado podia ler
-- CPF/PIX/e-mail de todos os usuários.
drop policy if exists tubex_users_select_own on public.users;
create policy tubex_users_select_own on public.users
  for select to authenticated
  using (
    id::text = auth.uid()::text
    or lower(email) = lower(coalesce(auth.jwt() ->> 'email', ''))
  );

commit;

-- IMPORTANTE: políticas RLS se SOMAM. Se o bloco A mostrou alguma política de SELECT
-- larga (ex.: "Enable read access for all users", qual = true, roles = {public}),
-- ela continua liberando a leitura de todo mundo. Apague-a trocando o nome abaixo:
--   drop policy "NOME_DA_POLITICA_LARGA" on public.users;
-- Políticas de INSERT/UPDATE/DELETE que existirem ficam inofensivas (sem GRANT não
-- adianta política), mas pode apagá-las também para não confundir.


-- -------------------------------------------------------------------------------------
-- C) USOS QUE NÃO FORAM REVOGADOS
-- -------------------------------------------------------------------------------------
-- Nenhum. A auditoria não achou gravação legítima em users com anon/authenticated:
-- - site: só components/affiliate-page.tsx gravava (cpf, pix_type, pix_key); migrado
--   para /api/affiliate/pix (service_role). PRECISA estar no ar ANTES de rodar o bloco B,
--   senão salvar PIX dá erro.
-- - backend da extensão (D:\SEOEXPLORER\TubeX\backend): planoSB.js, stripe-webhook.js,
--   youtube.js, youtube-channel.js usam SUPABASE_SERVICE_ROLE_KEY.
-- - extensão: só usa o Supabase para login (/auth/v1/authorize); não lê nem grava users.
-- Funções do banco (rpc) chamadas pelo servidor rodam com service_role ou como dono
-- da função (security definer), então não dependem destes GRANTs.


-- -------------------------------------------------------------------------------------
-- D) DESFAZER (só se algo quebrar). Tire os "--" e rode.
-- -------------------------------------------------------------------------------------
-- begin;
-- drop policy if exists tubex_users_select_own on public.users;
-- grant all on table public.users to anon, authenticated;   -- volta ao padrão do Supabase (como estava)
-- -- Só se o bloco A mostrou relrowsecurity = false antes:
-- -- alter table public.users disable row level security;
-- commit;


-- -------------------------------------------------------------------------------------
-- E) CONFERÊNCIA DEPOIS. Esperado:
--    1ª consulta: ZERO linhas (nenhum UPDATE/INSERT/DELETE para anon/authenticated).
--    2ª consulta: só "authenticated | SELECT".
--    3ª consulta: true.
-- -------------------------------------------------------------------------------------
select grantee, privilege_type, column_name
from information_schema.column_privileges
where table_schema = 'public' and table_name = 'users'
  and grantee in ('anon', 'authenticated')
  and privilege_type <> 'SELECT'
order by grantee, column_name;

select grantee, privilege_type
from information_schema.role_table_grants
where table_schema = 'public' and table_name = 'users'
  and grantee in ('anon', 'authenticated');

select relrowsecurity from pg_class where oid = 'public.users'::regclass;

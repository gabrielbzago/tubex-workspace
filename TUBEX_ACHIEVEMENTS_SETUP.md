# TubeX Creator Achievements — implantação

## O que foi adicionado
- Aba **Conquistas** no dashboard atual.
- Catálogo inicial de marcos públicos: inscritos, visualizações acumuladas e quantidade de vídeos.
- Sincronização autenticada com YouTube Data API (`youtube.readonly`).
- Histórico diário próprio, progresso, medalhas e pontos.
- Metas personalizadas por inscritos, visualizações e quantidade de vídeos.
- Comparação por faixa usando amostra de canais públicos presentes em `tubex_channel_view_snapshots`.
- E-mail imediato para marcos importantes e resumo semanal das novas conquistas usando Resend.
- Preferências de e-mail na própria tela.

## Antes do deploy
1. Execute `supabase/migrations/20261125_tubex_creator_achievements.sql` no SQL Editor do projeto Supabase usado pelo Workspace.
2. Configure no projeto Vercel do Workspace:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `RESEND_API_KEY`
   - `RESEND_FROM_EMAIL` (remetente/domínio verificado no Resend)
   - `NEXT_PUBLIC_APP_URL=https://tubexai.com.br` (ou o domínio oficial real do Workspace)
   - `CRON_SECRET` (segredo forte e privado)
3. Faça deploy do Workspace. O `vercel.json` agenda o resumo semanal para segunda-feira às 11:00 UTC (08:00 no horário de Brasília).
4. Na Vercel, confirme que o projeto tem Cron Jobs habilitado no plano contratado.
5. O usuário deve conectar/autorizar sua conta Google com o escopo `youtube.readonly` e clicar em **Atualizar meu canal**. Se a sessão já tiver `provider_token`, a tela tenta sincronizar ao abrir.

## Backend da extensão
Nenhum arquivo do ZIP `backend.zip` foi alterado nesta entrega. O backend já contém coleta pública diária em `tubex-channel-history-cron.js` / `youtube-channel.js`; o novo módulo usa o histórico público existente como amostra opcional de comparação e faz a sincronização do canal próprio pelo token Google autorizado do usuário, no Workspace.

## Limites conhecidos desta primeira entrega
- O catálogo inicial usa métricas públicas da YouTube Data API. CTR, retenção, horas assistidas e receita não são concedidos nem estimados: exigem consulta específica à YouTube Analytics API e permissões adequadas.
- A comparação por faixa é uma amostra de canais públicos acompanhados pelo TubeX, não representa todos os canais do YouTube. O percentil só aparece com pelo menos 10 canais na mesma faixa.
- As métricas são atualizadas pela checagem automática (veja abaixo) e também quando o criador abre a aba ou clica em **Atualizar meu canal**.
- O YouTube arredonda os inscritos para baixo em 3 algarismos (12.345 aparece como 12.300). O marco só é comemorado quando o número oficial chega nele.
- O resumo semanal envia apenas quando há conquistas novas na fila. Não envia mensagens vazias.
- O envio semanal depende do Vercel Cron e de `CRON_SECRET`, `RESEND_API_KEY` e `RESEND_FROM_EMAIL` válidos.
- O código foi preparado para integração com a estrutura recebida, mas deve passar por build/teste no ambiente Vercel e por teste real com Supabase, YouTube e Resend antes de ser considerado produção validada.


## Checagem automática e parabéns por e-mail (28/12/2026)
- `GET|POST /api/achievements/check` (com `Authorization: Bearer CRON_SECRET`) confere os marcos de todos os canais conectados e manda o parabéns pelo Resend, um e-mail por canal.
- O `vercel.json` chama a rota 1x por dia (12:00 UTC, 09:00 de Brasília). Para checar a cada 15 minutos em qualquer plano da Vercel, rode `supabase/tubex-achievements-cron.sql` depois do deploy.
- Os marcos ficam em `lib/tubex-milestones.ts` e entram sozinhos no `achievement_catalog`; não precisa de SQL.
- Marco cruzado nos últimos 7 dias (comparado ao histórico do canal) gera e-mail. Marco mais antigo entra na coleção em silêncio, marcado como "Já alcançada".
- Os números vêm de `YOUTUBE_API_KEY`, se existir na Vercel, ou da conexão Google do dono do site.

## Cota do Resend e fila de envio (29/12/2026)
- Limite: 100 e-mails por dia para tudo (`RESEND_DAILY_LIMIT` na Vercel muda; 0 = sem limite). O dia vira às 21h de Brasília.
- Marcos de 1 mil inscritos ou mais e de 1 milhão de visualizações ou mais saem no mesmo dia. Os outros usam o que sobra na checagem diária, por até 14 dias.
- Ordem do dia (UTC): 12h conquistas, 13h campanhas aos poucos, 14h resumo semanal com o que sobrar.
- Campanha aos poucos: rode `supabase/tubex-email-campaigns-20261229.sql` antes do deploy.

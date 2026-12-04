# TubeX AI v20: créditos diários + saldo do mês (2026-12-04)

## O que mudou
- **Chat renova todo dia** à meia-noite de Brasília (não acumula): Free 5, Start 25, Pro 60, Expert 110 créditos por dia.
- **Saldo do mês** para thumbnail (100) e mensagem com imagem (+12 por imagem): Start 300, Pro 1.000, Expert 2.500. Quando o dia acaba, o chat também usa esse saldo, e depois os pacotes.
- O saldo do mês renova no **dia-âncora de cada conta** (dia do primeiro uso após a migração, no máximo dia 28), não mais no dia 1 para todos.
- **Bônus de boas-vindas**: 100 créditos extras (não expiram) uma única vez por conta.
- **Teto de uso justo**: o servidor soma o custo real de API pago pela franquia em cada ciclo. Passou do teto, a franquia pausa até renovar e os pacotes continuam funcionando. Tetos (US$ por ciclo, cerca de 55% do preço a R$ 6,20): Free 0,25 · Start 1,75 · Pro 2,65 · Expert 4,40. Nenhum plano custa mais do que paga, mesmo no pior caso.
- Modo profundo nunca sai mais barato por causa de uma palavra-chave; documento anexado +2.
- Pacotes: 1.000 créditos R$ 29,90 (era 24,90) e 3.000 R$ 69,90 (era 59,90). 300 continua R$ 9,90. Se você criou Prices na Stripe (STRIPE_PRICE_AI_PACK_*), atualize lá também.
- Pico da Groq: a lista de reservas agora é gpt-oss-120b e depois Llama 4 Scout (cada modelo tem sua cota por minuto), antes da OpenAI e da fila automática.
- Cada resposta grava tokens e custo em US$ em `tubex_ai_chat_log` (colunas novas).

## Como publicar
1. Supabase → SQL Editor → rode `supabase/migrations/20261204_tubex_ai_daily_credits.sql`.
2. Faça commit e deploy normalmente. A ordem não importa: sem a migração, o site continua no modelo antigo (mensal) sem erro.
3. Opcional na Vercel: `GROQ_FALLBACK_MODELS` (lista de reservas) e `AI_MODEL_PRICES` (JSON `{"modelo":[entrada,saída]}` em US$ por milhão) se a Groq mudar preços.

## Conferir depois do deploy
```sql
select * from tubex_ai_spend order by usd desc limit 20;            -- quem está perto do teto
select day_key, count(*), sum(used) from tubex_ai_daily_usage group by 1 order by 1 desc limit 7;
select model, count(*), round(avg(cost_usd)::numeric, 5) from tubex_ai_chat_log
 where created_at > now() - interval '7 days' and cost_usd is not null group by 1;
```

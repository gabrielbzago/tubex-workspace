# TubeX AI v19 — chat profissional (01/12/2026)

## O que mudou
- **Respostas em streaming**: o texto aparece enquanto a IA escreve (como ChatGPT/Claude), com status ao vivo
  ("Lendo os dados do seu canal…", "Consultando buscas reais do YouTube…", "Escrevendo…").
- **Fila automática**: quando a Groq está lotada, o chat espera e reenvia sozinho (até 3x) mostrando a contagem,
  sem gastar créditos. Antes aparecia erro vermelho.
- **Modelos reserva**: se o modelo principal estiver lotado ou fora do ar, usa `GROQ_FALLBACK_MODELS`
  (padrão gpt-oss-120b e llama-3.3-70b). Cada modelo tem limite próprio na Groq, então a capacidade no pico multiplica.
- **Tempo da Vercel**: tudo termina antes de 60s. Antes, uma resposta lenta podia ser morta pela Vercel no meio
  (o usuário ficava sem resposta e os créditos não voltavam).
- **Imagens de qualquer tamanho**: referências da thumbnail e imagens do chat são reduzidas no navegador
  (fim do erro "excede o limite de 1,5 MB").
- **Thumbnail dentro da conversa**: fica salva no histórico, com "Salvar imagem" e "Fazer variação"; JPEG mais leve;
  tempo máximo 120s; mensagens de erro claras (filtro de segurança, ocupado) e créditos devolvidos.
- **Loja de créditos**: escolhe o pacote e paga no botão dourado; erro aparece dentro da loja; mostra o plano real
  (Admin só para owner), custo por ação e créditos por plano. O checkout volta para o domínio certo (tubexai.com.br).
- **Painel Owner**: nova tabela `tubex_ai_chat_log` grava cada pedido (ok/erro + código). A coluna Mensagens usa esse
  registro e mostra um selo vermelho com os erros que o assinante viu.

## O que fazer
1. Supabase > SQL Editor: rode `supabase/migrations/20261201_tubex_ai_chat_log.sql`.
2. Vercel (tubex-workspace): confira `GROQ_TPM_LIMIT` com o limite real da sua conta Groq. Se a conta ainda for Free,
   ative o plano Developer da Groq (pago por uso) e suba o `GROQ_TPM_LIMIT` — é o que mais evita fila no pico.
3. Opcional: `GROQ_FALLBACK_MODELS` e `NEXT_PUBLIC_APP_URL=https://tubexai.com.br`.
4. Commit + push (deploy).

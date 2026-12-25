const MODEL = "openai/gpt-4.1-mini";

// Best-effort per-instance protection. Production apps should add a shared rate limiter.
const requests = new Map();


function send(res, status, body) {
  res.status(status).setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.end(JSON.stringify(body));
}

function parseModelJson(value) {
  if (typeof value !== "string") throw new Error("Resposta inesperada do modelo.");
  const cleaned = value.trim().replace(/^\`\`\`(?:json)?\s*/i, "").replace(/\s*\`\`\`$/, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("A IA não retornou um plano estruturado.");
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return send(res, 405, { error: "Método não permitido." });
  }

  const ip = String(req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  const now = Date.now();
  const recent = (requests.get(ip) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 8) return send(res, 429, { error: "Limite de 8 análises por hora atingido. Tente mais tarde." });
  recent.push(now);
  requests.set(ip, recent);

  const body = req.body || {};
  const { image, mimeType, category, details, preferences = [] } = body;
  if (typeof image !== "string" || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    return send(res, 400, { error: "Envie uma foto JPG, PNG ou WEBP válida." });
  }
  const bytes = Buffer.from(image, "base64");
  if (!bytes.length) return send(res, 400, { error: "A imagem enviada está vazia ou inválida." });
  if (typeof category !== "string" || category.length > 120 || typeof details !== "string" || details.length > 1200) {
    return send(res, 400, { error: "Os detalhes enviados são inválidos. Tente novamente." });
  }

  // Vercel injects the deployment OIDC token into the incoming Function request header at runtime.
  // Keep the environment-variable fallback for local development when available.
  const token = req.headers["x-vercel-oidc-token"] || process.env.VERCEL_OIDC_TOKEN;
  if (!token) return send(res, 503, { error: "A autenticação segura da IA ainda não está disponível nesta prévia." });

  const prompt = `Você é o investigador visual do Resolve Aí. A pessoa enviou uma foto porque NÃO sabe exatamente o que está acontecendo nem como resolver. Sua função é investigar a imagem e orientar o próximo passo, sem exigir que ela saiba descrever o problema.

Observe a imagem com atenção. Identifique o objeto/situação quando possível, descreva apenas pistas realmente visíveis e apresente as hipóteses mais prováveis. Não invente detalhes que a foto não mostra e não trate hipótese como certeza.
Se a foto não permitir identificar o problema, diga isso claramente e faça UMA pergunta objetiva que ajude a avançar. Mesmo assim, ofereça uma primeira verificação segura ou peça uma foto de outro ângulo/mais próxima, conforme fizer sentido.
Não peça ao usuário para repetir informações que já forneceu. Não faça perguntas desnecessárias. Priorize ações simples, seguras e de baixo custo. Nunca instrua a abrir equipamentos ligados à tomada, mexer em fiação, gás, estruturas ou mecanismos perigosos. Se houver risco, oriente parar e procurar profissional.

Categoria informada (pode estar vazia): ${category || "nenhuma; identifique pela imagem"}
Detalhe adicional (pode estar vazio): ${details.trim() || "nenhum"}
Preferências: ${Array.isArray(preferences) ? preferences.slice(0, 5).join(", ") : "nenhuma"}

Responda em português brasileiro, linguagem simples e direta. Retorne APENAS JSON válido com estas chaves string:
{"cause":"o que parece estar acontecendo; diferencie fato visível de hipótese","clues":"pistas específicas que você observou na imagem; se não houver, diga isso","confidence":"baixa, média ou alta e por quê, em uma frase","question":"uma única pergunta essencial, somente se realmente precisar de informação; caso contrário string vazia","steps":"passos numerados para investigar ou resolver, começando pelo mais seguro; se não for possível orientar reparo, diga o que verificar ou fotografar","tools":"materiais/ferramentas necessários, ou diga que ainda não é possível determinar","estimate":"dificuldade e custo aproximado em reais somente se houver base; caso contrário explique que depende da confirmação","safety":"riscos relevantes e quando parar e chamar um profissional"}`

  try {
    const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        max_tokens: 1200,
        messages: [{ role: "user", content: [
          { type: "text", text: prompt },
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${image}`, detail: "high" } }
        ] }]
      }),
      signal: AbortSignal.timeout(55000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = response.status === 402 ? "O serviço de IA está sem créditos disponíveis." :
        response.status === 401 || response.status === 403 ? "A autenticação da IA foi recusada. Verifique a configuração do projeto." :
        "O serviço de IA não conseguiu responder agora. Tente novamente.";
      console.error("AI Gateway error", response.status, result.error?.message || "");
      return send(res, 502, { error: message });
    }
    const content = result.choices?.[0]?.message?.content;
    const text = Array.isArray(content) ? content.map((part) => part.text || "").join("\n") : content;
    const data = parseModelJson(text);
    const fields = ["cause", "clues", "confidence", "steps", "tools", "estimate", "safety"];
    if (fields.some((key) => typeof data[key] !== "string" || !data[key].trim()) || typeof data.question !== "string") {
      return send(res, 502, { error: "A análise veio incompleta. Tente novamente." });
    }
    return send(res, 200, Object.fromEntries(fields.map((key) => [key, data[key].slice(0, 3500)])));
  } catch (error) {
    console.error("Resolve Aí analysis failed", error?.message || error);
    return send(res, 502, { error: "Não foi possível analisar agora. Verifique sua conexão e tente novamente." });
  }
}

module.exports = handler;
module.exports.config = { api: { bodyParser: { sizeLimit: "5mb" } } };

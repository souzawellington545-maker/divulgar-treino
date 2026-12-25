const MODEL = "gemini-3.5-flash-lite";
const requests = new Map();

function send(res, status, body) {
  res.status(status).setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.end(JSON.stringify(body));
}

function parseModelJson(value) {
  if (typeof value !== "string") throw new Error("Resposta inesperada do Gemini.");
  const cleaned = value.trim().replace(/^\s*json\s*/i, "");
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

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return send(res, 503, { error: "Falta conectar a chave gratuita do Gemini. Configure GEMINI_API_KEY nas variáveis do projeto." });
  }

  const ip = String(req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  const now = Date.now();
  const recent = (requests.get(ip) || []).filter((time) => now - time < 60 * 60 * 1000);
  if (recent.length >= 8) return send(res, 429, { error: "Limite de 8 análises por hora atingido. Tente mais tarde." });

  const body = req.body || {};
  const { image, mimeType, category, details, preferences = [] } = body;
  if (typeof image !== "string" || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
    return send(res, 400, { error: "Envie uma foto JPG, PNG ou WEBP válida." });
  }
  const bytes = Buffer.from(image, "base64");
  if (!bytes.length || bytes.length > 4 * 1024 * 1024) {
    return send(res, 400, { error: "A foto está vazia ou ficou grande demais. Tente outra foto." });
  }
  if (typeof category !== "string" || category.length > 120 || typeof details !== "string" || details.length > 1200) {
    return send(res, 400, { error: "Os detalhes enviados são inválidos. Tente novamente." });
  }

  const prompt = [
    "Você é o investigador visual do Resolve Aí. A pessoa enviou uma foto porque NÃO sabe exatamente o que está acontecendo nem como resolver. Investigue a imagem e oriente o próximo passo, sem exigir que ela saiba descrever o problema.",
    "Observe a imagem com atenção. Identifique o objeto/situação quando possível, descreva apenas pistas realmente visíveis e apresente as hipóteses mais prováveis. Não invente detalhes que a foto não mostra e não trate hipótese como certeza.",
    "Se a foto não permitir identificar o problema, diga isso claramente e faça UMA pergunta objetiva que ajude a avançar. Mesmo assim, ofereça uma primeira verificação segura ou peça uma foto de outro ângulo/mais próxima, conforme fizer sentido.",
    "Priorize ações simples, seguras e de baixo custo. Nunca instrua a abrir equipamentos ligados à tomada, mexer em fiação, gás, estruturas ou mecanismos perigosos. Se houver risco, oriente parar e procurar profissional.",
    "Categoria informada: " + (category || "nenhuma; identifique pela imagem"),
    "Detalhe adicional: " + (details.trim() || "nenhum"),
    "Preferências: " + (Array.isArray(preferences) ? preferences.slice(0, 5).join(", ") : "nenhuma"),
    "Responda em português brasileiro, linguagem simples e direta. Retorne APENAS JSON válido com estas chaves string:",
    '{"cause":"o que parece estar acontecendo; diferencie fato visível de hipótese","clues":"pistas específicas observadas na imagem","confidence":"baixa, média ou alta e por quê","question":"uma única pergunta essencial ou string vazia","steps":"passos numerados para investigar ou resolver, começando pelo mais seguro","tools":"materiais/ferramentas necessários ou diga que ainda não é possível determinar","estimate":"dificuldade e custo aproximado em reais somente se houver base","safety":"riscos relevantes e quando parar e chamar um profissional"}'
  ].join("\n\n");

  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent", {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: image } }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 1600, responseMimeType: "application/json" }
      }),
      signal: AbortSignal.timeout(55000)
    });

    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("Gemini API error", response.status, result.error?.message || "");
      const message = response.status === 400 ? "O Gemini recusou a foto ou o formato enviado. Tente outra imagem." :
        response.status === 401 || response.status === 403 ? "A chave do Gemini não foi aceita. Confira GEMINI_API_KEY." :
        response.status === 429 ? "O limite gratuito do Gemini foi atingido por enquanto. Aguarde e tente novamente." :
        "O Gemini não conseguiu responder agora. Tente novamente.";
      return send(res, 502, { error: message });
    }

    const output = result.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("\n");
    const data = parseModelJson(output);
    const fields = ["cause", "clues", "confidence", "steps", "tools", "estimate", "safety"];
    if (fields.some((key) => typeof data[key] !== "string" || !data[key].trim()) || typeof data.question !== "string") {
      return send(res, 502, { error: "A análise veio incompleta. Tente novamente." });
    }
    recent.push(now);
    requests.set(ip, recent);
    return send(res, 200, Object.fromEntries([...fields, "question"].map((key) => [key, data[key].slice(0, 3500)])));
  } catch (error) {
    console.error("Resolve Aí Gemini analysis failed", error?.message || error);
    return send(res, 502, { error: "Não foi possível analisar agora. Verifique sua conexão e tente novamente." });
  }
}

module.exports = handler;
module.exports.config = { api: { bodyParser: { sizeLimit: "5mb" } } };

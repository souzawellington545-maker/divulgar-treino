const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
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
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return send(res, 413, { error: "A foto precisa ter até 3 MB." });
  if (typeof category !== "string" || category.length > 80 || typeof details !== "string" || details.trim().length < 5 || details.length > 1200) {
    return send(res, 400, { error: "Informe a categoria e descreva o problema em pelo menos 5 caracteres." });
  }

  const token = req.headers["x-vercel-oidc-token"];
  if (!token) return send(res, 503, { error: "A autenticação segura da IA ainda não está disponível nesta prévia." });

  const prompt = `Você é o assistente do Resolve Aí, especializado em orientar pessoas sobre problemas cotidianos com segurança. Analise a foto junto com a descrição. Não afirme certeza quando a imagem não permitir. Não invente peças, medições ou causas. Se for perigoso, recomende parar e procurar profissional.
Categoria: ${category}
Relato: ${details.trim()}
Preferências: ${Array.isArray(preferences) ? preferences.slice(0, 5).join(", ") : "nenhuma"}
Responda em português brasileiro, com linguagem simples e prática. Retorne APENAS JSON válido com estas chaves string:
{"cause":"o que pode estar acontecendo e o grau de certeza","steps":"passos numerados, começando pelo mais seguro","tools":"materiais/ferramentas e alternativas econômicas","estimate":"dificuldade (baixa/média/alta) e faixa de custo aproximada em reais, deixando claro quando não der para estimar","safety":"alertas importantes e quando chamar um profissional"}`;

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
    const fields = ["cause", "steps", "tools", "estimate", "safety"];
    if (fields.some((key) => typeof data[key] !== "string" || !data[key].trim())) {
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

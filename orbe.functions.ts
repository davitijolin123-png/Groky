import { createServerFn } from "@tanstack/react-start";

export const MODES = ["conversa", "planejar", "escrever", "codigo", "imagem"] as const;
export type Mode = (typeof MODES)[number];

export type ChatTurn = {
  role: "user" | "assistant";
  content: string;
  image?: string;
};

type Payload = {
  messages: ChatTurn[];
  mode: Mode;
  memory: string;
};

const MODE_HINT: Record<Mode, string> = {
  conversa: "Converse com naturalidade. Seja direto e útil, sem roteiro.",
  planejar: "Monte um plano concreto. Use lista numerada quando isso ajudar de verdade.",
  escrever: "Entregue o texto pronto. Só explique o processo se pedirem.",
  codigo: "Entregue código utilizável em bloco markdown, com pouco texto em volta.",
  imagem: "A pessoa está no modo de imagem.",
};

function asMode(value: unknown): Mode {
  return MODES.includes(value as Mode) ? (value as Mode) : "conversa";
}

function plain(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim();
}

function explicitImage(text: string): boolean {
  const said = plain(text);
  return /(faz|faca|fazer|gera|gerar|cria|criar|desenha|desenhar|ilustra|ilustrar|pinta|pintar).{0,48}(imagem|foto|ilustracao|desenho|retrato)/.test(
    said,
  );
}

function shouldImagine(text: string, mode: Mode): boolean {
  if (bareImageAsk(text)) return false;
  if (mode === "imagem") return plain(text).length >= 8;
  return explicitImage(text);
}

function bareImageAsk(text: string): boolean {
  const said = plain(text).replace(/[.!?]+$/g, "").trim();
  return /^(por favor\s+)?(me\s+)?(faz|faca|gera|gerar|cria|criar|desenha|quero|quero ver)?\s*(uma\s+)?(imagem|foto|ilustracao|desenho)$/.test(
    said,
  );
}

function humanize(status: number, raw: string): string {
  if (/spending-limit|run out of credits|need a grok subscription|credits/i.test(raw)) {
    return "Os créditos de imagem desta conta acabaram. Dá para conversar, planejar, escrever e pedir código. A imagem volta quando houver crédito.";
  }
  if (status === 429) return "Muitos pedidos agora. Espera um instante e tenta de novo.";
  if (status === 401 || status === 403) return "A IA não está disponível nesta conta.";
  return "Não consegui responder agora. Tenta de novo.";
}

async function readError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown; code?: unknown };
    const error = typeof body.error === "string" ? body.error : "";
    const code = typeof body.code === "string" ? body.code : "";
    return humanize(res.status, `${code} ${error}`);
  } catch {
    return humanize(res.status, "");
  }
}

function readContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .join("")
    .trim();
}

async function complete(apiKey: string, system: string, messages: { role: string; content: string }[]) {
  const res = await fetch("https://api.x.ai/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(45000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "grok-4.5",
      max_tokens: 1000,
      temperature: 0.7,
      messages: [{ role: "system", content: system }, ...messages],
    }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as {
    choices?: { message?: { content?: unknown } }[];
  };
  const text = readContent(body.choices?.[0]?.message?.content);
  if (!text) throw new Error("A resposta veio vazia. Tenta de novo.");
  return text;
}

async function imagine(apiKey: string, prompt: string): Promise<string> {
  const res = await fetch("https://api.x.ai/v1/images/generations", {
    method: "POST",
    signal: AbortSignal.timeout(50000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "grok-imagine-image",
      prompt: prompt.slice(0, 900),
      n: 1,
      response_format: "url",
    }),
  });
  if (!res.ok) throw new Error(await readError(res));
  const body = (await res.json()) as { data?: { url?: string }[] };
  const url = body.data?.[0]?.url;
  if (!url) throw new Error("A imagem não voltou. Descreve a cena de outro jeito.");
  return url;
}

export const askOrbe = createServerFn({ method: "POST" })
  .validator((input: Payload): Payload => {
    if (!input || !Array.isArray(input.messages) || input.messages.length === 0) {
      throw new Error("Manda uma mensagem para o ORBE.");
    }
    const messages = input.messages.slice(-10).map((turn) => {
      if (!turn || (turn.role !== "user" && turn.role !== "assistant")) {
        throw new Error("Mensagem inválida.");
      }
      const content = typeof turn.content === "string" ? turn.content.trim().slice(0, 4000) : "";
      const image = typeof turn.image === "string" ? turn.image.slice(0, 2000) : undefined;
      if (!content && !image) throw new Error("Mensagem vazia.");
      return image ? { role: turn.role, content, image } : { role: turn.role, content };
    });
    const memory = typeof input.memory === "string" ? input.memory.trim().slice(0, 400) : "";
    return { messages, mode: asMode(input.mode), memory };
  })
  .handler(async ({ data }) => {
    const apiKey = process.env.XAI_API_KEY;
    if (!apiKey) throw new Error("A IA não está disponível neste ambiente.");

    const lastUser = [...data.messages].reverse().find((turn) => turn.role === "user");
    const question = lastUser?.content ?? "";
    const history = data.messages
      .map((turn) => ({
        role: turn.role,
        content: turn.content || (turn.image ? "Enviei a imagem gerada." : ""),
      }))
      .filter((turn) => turn.content);

    const memoryLine = data.memory ? `A pessoa pediu para lembrar: ${data.memory}` : "";
    const system = [
      "Você é ORBE, um assistente.",
      "Fale no idioma da pessoa. O padrão é português do Brasil.",
      "Seja claro, específico e útil. Responda ao que foi pedido, não a um roteiro.",
      "Não diga que acessou a internet, executou ferramentas ou gerou uma imagem se isso não aconteceu.",
      MODE_HINT[data.mode],
      memoryLine,
    ]
      .filter(Boolean)
      .join(" ");

    if (shouldImagine(question, data.mode)) {
      const url = await imagine(apiKey, question);
      return { text: "", image: url };
    }

    const needsScene = data.mode === "imagem" || bareImageAsk(question);
    const text = await complete(
      apiKey,
      needsScene
        ? `${system} A pessoa quer uma imagem, mas ainda não descreveu a cena. Pergunte o que ela quer ver, em uma ou duas frases, com um exemplo concreto.`
        : system,
      history,
    );
    return { text, image: undefined as string | undefined };
  });

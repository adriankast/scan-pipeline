import { isIP } from "node:net";

export interface Schema {
  type: "object";
  properties: Record<string, { type: "string" | "boolean"; maxLength?: number; enum?: string[] }>;
  required: string[];
}

/**
 * Ollama normally enforces the schema, but some model and version combinations
 * ignore it when thinking is off. So accept JSON wrapped in other text, and
 * check it here instead of trusting it.
 */
export function parseAnswer<T>(content: string, schema: Schema): T {
  const json = /\{[\s\S]*\}/.exec(content)?.[0];
  if (!json) throw new Error("the answer contains no JSON");
  const answer = JSON.parse(json) as Record<string, unknown>;
  for (const key of schema.required) {
    const rule = schema.properties[key]!;
    const value = answer[key];
    if (typeof value !== rule.type || (rule.enum && !rule.enum.includes(value as string))) {
      throw new Error(`the answer has no valid "${key}"`);
    }
  }
  return answer as T;
}

export class Ollama {
  readonly url: string;
  readonly model: string;

  constructor(url: string, model: string) {
    assertPrivate(url, model);
    this.url = url.replace(/\/+$/, "");
    this.model = model;
  }

  /** Fail early, before spending minutes on OCR. */
  async check(): Promise<void> {
    let names: string[];
    try {
      const res = await fetch(`${this.url}/api/tags`, { signal: AbortSignal.timeout(5000) });
      names = ((await res.json()) as { models: { name: string }[] }).models.map((m) => m.name);
    } catch {
      throw new Error(`Cannot reach Ollama at ${this.url}. Is it running?`);
    }
    if (!names.includes(this.model) && !names.includes(`${this.model}:latest`)) {
      throw new Error(`Model "${this.model}" is not installed at ${this.url} (found: ${names.join(", ")})`);
    }
    try {
      await this.ask("Is water wet?", {
        type: "object",
        properties: { answer: { type: "boolean" } },
        required: ["answer"],
      });
    } catch (error) {
      throw new Error(`Model "${this.model}" gives no usable answers: ${(error as Error).message}`);
    }
  }

  /** Ask for an answer that matches a JSON schema. */
  async ask<T>(prompt: string, schema: Schema): Promise<T> {
    const res = await fetch(`${this.url}/api/chat`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(280_000),
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: "user", content: `${prompt}\n\nAnswer only with JSON matching this schema: ${JSON.stringify(schema)}` }],
        // Thinking would use up the answer length and take far longer.
        think: false,
        format: schema,
        stream: false,
        keep_alive: "10m",
        options: { temperature: 0, num_ctx: 4096, num_predict: 300 },
      }),
    });
    if (!res.ok) throw new Error(`Ollama answered ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { message: { content: string } };
    return parseAnswer<T>(body.message.content, schema);
  }
}

/** Documents must never leave the local network. */
export function assertPrivate(url: string, model: string): void {
  const host = new URL(url).hostname;
  const local =
    host === "localhost" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    (isIP(host) === 4 && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host));
  if (!local) {
    throw new Error(`Refusing to send documents to ${host}: not a local network address`);
  }
  if (/[:-]cloud$/.test(model)) {
    throw new Error(`Refusing to use ${model}: Ollama runs cloud models on remote servers`);
  }
}

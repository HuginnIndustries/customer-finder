// llm-recorder-server (spec-M36; MS1 gate, spec-SP1): node:http on 127.0.0.1 (ephemeral port) that emulates the two
// wire protocols the real pinned pi-ai speaks to it — OpenAI-compatible `POST …/chat/completions` and Anthropic
// `POST …/v1/messages` (both streamed as SSE, since pi-ai always streams) — and records method, path, headers and
// body of every request. Replies are scripted per request (a queue, then the default). It also reports connections
// closed by the client (T-LLM-06) and can hold a response for a delay (T-LLM-06/07). Never touches the internet.
import http from "node:http";
import type net from "node:net";
import { PiLlmClient } from "../../src/adapters/llm-pi/index.js";
import type { LlmFactory } from "../../src/services/settings/index.js";

export interface RecordedLlmRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
  /** Resolved when the client closes the connection before the response finished. */
  closedEarly: boolean;
}

export type RecorderReply =
  | {
      kind: "text";
      text: string;
      /** OpenAI `finish_reason` / Anthropic `stop_reason` equivalent; default "stop". */
      finish?: "stop" | "length";
      usage?: { input: number; output: number };
      delayMs?: number;
    }
  | { kind: "status"; status: number; body: unknown; headers?: Record<string, string>; delayMs?: number }
  | { kind: "redirect"; status?: 301 | 302 | 307 | 308; location: string };

export class LlmRecorderServer {
  readonly requests: RecordedLlmRequest[] = [];
  readonly #queue: RecorderReply[] = [];
  #default: RecorderReply = { kind: "text", text: "OK", usage: { input: 12, output: 3 } };
  readonly #server: http.Server;
  readonly #sockets = new Set<net.Socket>();
  readonly #timers = new Set<NodeJS.Timeout>();
  port = 0;

  private constructor() {
    this.#server = http.createServer((req, res) => void this.#handle(req, res));
    this.#server.on("connection", (s) => {
      this.#sockets.add(s);
      s.on("close", () => this.#sockets.delete(s));
    });
  }

  static async start(): Promise<LlmRecorderServer> {
    const s = new LlmRecorderServer();
    await new Promise<void>((resolve) => s.#server.listen(0, "127.0.0.1", resolve));
    s.port = (s.#server.address() as net.AddressInfo).port;
    return s;
  }

  /** `http://127.0.0.1:<port>` (no trailing slash). */
  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Queue replies for the next requests (in order); afterwards the default reply answers. */
  reply(...r: RecorderReply[]): this {
    this.#queue.push(...r);
    return this;
  }

  setDefault(r: RecorderReply): this {
    this.#default = r;
    return this;
  }

  async close(): Promise<void> {
    for (const t of this.#timers) clearTimeout(t);
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    let json: unknown = null;
    try {
      json = JSON.parse(body);
    } catch {
      json = null;
    }
    const rec: RecordedLlmRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      body,
      json,
      closedEarly: false,
    };
    this.requests.push(rec);
    res.on("close", () => {
      if (!res.writableFinished) rec.closedEarly = true;
    });
    const reply = this.#queue.shift() ?? this.#default;
    if (reply.kind !== "redirect" && reply.delayMs) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          this.#timers.delete(t);
          resolve();
        }, reply.delayMs);
        this.#timers.add(t);
        res.on("close", () => {
          clearTimeout(t);
          this.#timers.delete(t);
          resolve();
        });
      });
      if (res.destroyed || rec.closedEarly) return;
    }
    if (reply.kind === "redirect") {
      res.writeHead(reply.status ?? 307, { location: reply.location, "content-length": "0" });
      res.end();
      return;
    }
    if (reply.kind === "status") {
      const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(text);
      return;
    }
    const model = (json as { model?: string } | null)?.model ?? "recorded-model";
    if (rec.path.includes("/messages")) this.#anthropic(res, reply, model);
    else this.#openai(res, reply, model);
  }

  #sse(res: http.ServerResponse, events: { event?: string; data: unknown }[]): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const e of events) {
      if (e.event) res.write(`event: ${e.event}\n`);
      res.write(`data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`);
    }
    res.end();
  }

  #anthropic(res: http.ServerResponse, r: Extract<RecorderReply, { kind: "text" }>, model: string): void {
    const usage = r.usage ?? { input: 0, output: 0 };
    this.#sse(res, [
      {
        event: "message_start",
        data: {
          type: "message_start",
          message: {
            id: "msg_rec_1",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: usage.input, output_tokens: 0 },
          },
        },
      },
      {
        event: "content_block_start",
        data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      },
      {
        event: "content_block_delta",
        data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: r.text } },
      },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      {
        event: "message_delta",
        data: {
          type: "message_delta",
          delta: { stop_reason: r.finish === "length" ? "max_tokens" : "end_turn", stop_sequence: null },
          usage: { output_tokens: usage.output },
        },
      },
      { event: "message_stop", data: { type: "message_stop" } },
    ]);
  }

  #openai(res: http.ServerResponse, r: Extract<RecorderReply, { kind: "text" }>, model: string): void {
    const base = { id: "chatcmpl-rec-1", object: "chat.completion.chunk", created: 1_760_000_000, model };
    const events: { data: unknown }[] = [
      {
        data: { ...base, choices: [{ index: 0, delta: { role: "assistant", content: r.text }, finish_reason: null }] },
      },
      { data: { ...base, choices: [{ index: 0, delta: {}, finish_reason: r.finish ?? "stop" }] } },
    ];
    if (r.usage) {
      events.push({
        data: {
          ...base,
          choices: [],
          usage: {
            prompt_tokens: r.usage.input,
            completion_tokens: r.usage.output,
            total_tokens: r.usage.input + r.usage.output,
          },
        },
      });
    }
    events.push({ data: "[DONE]" });
    this.#sse(res, events);
  }
}

/**
 * An `LlmFactory` that builds the REAL pi-ai adapter (`adapters/llm-pi`) for each config generation and points the
 * built-in provider at this recorder (Anthropic at the origin, OpenAI-style built-ins at `/v1`; `openai_compatible`
 * keeps its configured base URL). Every built client is kept in `clients` (T-LLM-11: the same instance id).
 */
export function recorderLlmFactory(rec: LlmRecorderServer): LlmFactory & { clients: PiLlmClient[] } {
  const clients: PiLlmClient[] = [];
  const build: LlmFactory = (llm, ctx) => {
    const client = new PiLlmClient(llm, ctx.secrets, {
      builtinBaseUrl: llm.provider === "anthropic" ? rec.origin : `${rec.origin}/v1`,
    });
    clients.push(client);
    return client;
  };
  return Object.assign(build, { clients });
}

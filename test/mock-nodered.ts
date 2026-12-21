import { createServer } from "node:http";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: NodeJS.Dict<string | string[]>;
  body: unknown;
}

export interface MockReply {
  status?: number;
  body?: unknown;
}

export type MockHandler = (req: RecordedRequest) => MockReply;

export interface MockNodeRed {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

function parseBody(chunks: Buffer[]): unknown {
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw === "") return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export async function startMockNodeRed(handler: MockHandler): Promise<MockNodeRed> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: req.headers,
        body: parseBody(chunks),
      };
      requests.push(recorded);

      let reply: MockReply | undefined;
      try {
        reply = handler(recorded);
      } catch (err) {
        reply = { status: 500, body: { message: String(err) } };
      }
      reply ??= { status: 404, body: { code: "not_found", message: "no mock route" } };

      if (reply.body === undefined) {
        res.writeHead(reply.status ?? 200).end();
        return;
      }
      if (typeof reply.body === "string") {
        res.writeHead(reply.status ?? 200, { "content-type": "text/plain" });
        res.end(reply.body);
        return;
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

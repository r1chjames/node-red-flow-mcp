import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Duplex } from "node:stream";

export interface MockCommsSocket {
  readonly messages: Array<Record<string, unknown>>;
  readonly rawMessages: string[];
  readonly closed: boolean;
  sendJson(value: unknown): void;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
  destroy(): void;
}

export type MockCommsMessageHandler = (conn: MockCommsSocket, message: Record<string, unknown>) => void;

export interface MockCommsServerOptions {
  path?: string;
  onMessage?: MockCommsMessageHandler;
  onConnect?: (conn: MockCommsSocket) => void;
}

export interface MockCommsServer {
  readonly url: string;
  readonly connections: MockCommsSocket[];
  close(): Promise<void>;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

export async function startMockCommsServer(options: MockCommsServerOptions = {}): Promise<MockCommsServer> {
  const expectedPath = options.path ?? "/comms";
  const connections: MockCommsSocket[] = [];
  const sockets = new Set<Duplex>();

  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (req.url !== expectedPath || typeof key !== "string" || key === "") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    sockets.add(socket);
    socket.on("error", () => {});

    const messages: Array<Record<string, unknown>> = [];
    const rawMessages: string[] = [];
    let closed = false;

    const sendFrame = (opcode: number, payload: Buffer): void => {
      if (!socket.destroyed) socket.write(frame(opcode, payload));
    };

    const conn: MockCommsSocket = {
      messages,
      rawMessages,
      get closed() {
        return closed;
      },
      sendJson(value) {
        sendFrame(0x1, Buffer.from(JSON.stringify(value), "utf8"));
      },
      sendText(text) {
        sendFrame(0x1, Buffer.from(text, "utf8"));
      },
      close(code = 1000, reason = "") {
        if (closed) return;
        const reasonBuf = Buffer.from(reason, "utf8");
        const payload = Buffer.alloc(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        reasonBuf.copy(payload, 2);
        closed = true;
        sendFrame(0x8, payload);
        socket.end();
      },
      destroy() {
        closed = true;
        socket.destroy();
      },
    };
    connections.push(conn);

    const finishClose = (): void => {
      if (!closed) {
        closed = true;
        sendFrame(0x8, Buffer.from([0x03, 0xe8]));
      }
      socket.end();
    };

    const handleMessage = (opcode: number, payload: Buffer): void => {
      if (opcode !== 0x1) return;
      const text = payload.toString("utf8");
      rawMessages.push(text);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const record = parsed as Record<string, unknown>;
      messages.push(record);
      options.onMessage?.(conn, record);
    };

    let buffer = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentOpcode: number | undefined;

    const parse = (): void => {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;

        if (len === 126) {
          if (buffer.length < offset + 2) return;
          len = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (len === 127) {
          if (buffer.length < offset + 8) return;
          const big = buffer.readBigUInt64BE(offset);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
            socket.destroy();
            return;
          }
          len = Number(big);
          offset += 8;
        }

        let mask: Buffer | undefined;
        if (masked) {
          if (buffer.length < offset + 4) return;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        if (buffer.length < offset + len) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + len));
        buffer = buffer.subarray(offset + len);

        if (mask) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i % 4];
          }
        }

        if (opcode === 0x8) {
          finishClose();
          return;
        } else if (opcode === 0x9) {
          sendFrame(0xa, payload);
        } else if (opcode === 0xa) {
          // ignore pong
        } else if (opcode === 0x0) {
          if (fragmentOpcode === undefined) continue;
          fragments.push(payload);
          if (fin) {
            const assembled = Buffer.concat(fragments);
            const finishedOpcode = fragmentOpcode;
            fragments = [];
            fragmentOpcode = undefined;
            handleMessage(finishedOpcode, assembled);
          }
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            handleMessage(opcode, payload);
          } else {
            fragmentOpcode = opcode;
            fragments = [payload];
          }
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      parse();
    });
    socket.on("close", () => {
      closed = true;
      sockets.delete(socket);
    });

    options.onConnect?.(conn);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("unexpected server address");
  }
  const url = `ws://127.0.0.1:${address.port}${expectedPath}`;

  return {
    url,
    connections,
    close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function waitFor(condition: () => boolean, timeoutMs = 2000, intervalMs = 5): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

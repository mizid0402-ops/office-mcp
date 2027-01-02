import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { shellHtml } from "./web-shell.js";

export interface WebPanel {
  html(): string;
  call(name: string, input: unknown): Promise<{ [key: string]: unknown }>;
}

const MAX_REQUEST_BYTES = 1_000_000;
const PORTS_TO_TRY = 5;

/** The same address every time for a data directory, so a page left open keeps working when another tool becomes host. */
export function panelPort(dataDir: string) {
  return 41_000 + createHash("sha256").update(resolve(dataDir).toLowerCase()).digest().readUInt32BE(0) % 7000;
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("请求过大");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as { name: string; arguments?: unknown };
}

/** Serves the panel to browsers on this computer. With `strict` it is this very port or none. */
export async function startWeb(panel: WebPanel, firstPort: number, onRequest = () => {}, strict = false) {
  let origins = new Set<string>();
  const server = createServer((request, response) => {
    const answer = (status: number, type: string, body: string, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store",
        "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...headers });
      response.end(body);
    };
    const refuse = (status: number, text: string) => answer(status, "text/plain", text);
    // Only a page opened at this very address: another site could otherwise point its own host name here.
    if (!origins.has(`http://${request.headers.host}`)) return refuse(403, "地址不对");
    onRequest();
    const site = request.headers["sec-fetch-site"], dest = request.headers["sec-fetch-dest"];
    if (request.method === "GET" && request.url === "/") {
      return answer(200, "text/html", shellHtml, { "content-security-policy": "frame-ancestors 'none'" });
    }
    if (request.method === "GET" && request.url === "/app.html") {
      // This page carries the panel key, so it is not handed to other sites or to tools that merely fetch the address.
      if (site !== "same-origin" || dest !== "iframe") return refuse(403, "请在浏览器里打开办公室首页");
      try {
        return answer(200, "text/html", panel.html(), { "content-security-policy": "frame-ancestors 'self'" });
      } catch (error) {
        return refuse(503, (error as Error).message);
      }
    }
    if (request.method === "POST" && request.url === "/call") {
      if (!origins.has(request.headers.origin ?? "") || request.headers["content-type"] !== "application/json") {
        return refuse(403, "请求来源不对");
      }
      readBody(request).then(({ name, arguments: input }) => panel.call(name, input))
        .catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }))
        .then(result => answer(200, "application/json", JSON.stringify(result)));
      return;
    }
    refuse(404, "没有这个页面");
  });
  let port = firstPort;
  for (let attempt = 1; ; attempt++, port++) {
    try {
      await new Promise<void>((done, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => { server.off("error", reject); done(); });
      });
      break;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Windows may also reserve ranges of ports, which it reports as EACCES.
      const taken = code === "EADDRINUSE" || code === "EACCES";
      if (strict && taken) {
        throw new Error(`网页面板的端口 ${port} ${code === "EADDRINUSE" ? "已被其他程序占用" : "被 Windows 保留或没有使用权限"}（${code}），办公室服务没有启动`, { cause: error });
      }
      if (attempt >= PORTS_TO_TRY || !taken) throw error;
    }
  }
  const actual = (server.address() as AddressInfo).port;
  origins = new Set([`http://127.0.0.1:${actual}`, `http://localhost:${actual}`]);
  return {
    url: `http://127.0.0.1:${actual}/`,
    close: () => new Promise<void>(done => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

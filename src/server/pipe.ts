import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";

interface Request {
  id: string;
  token: string;
  method: string;
  params: unknown;
}

interface Response {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export async function startPipe(name: string, token: string, dispatch: (method: string, params: unknown) => unknown) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const lines = createInterface({ input: socket });
    socket.on("error", () => socket.destroy());
    lines.on("error", () => socket.destroy());
    lines.on("line", line => {
      let request: Request;
      try {
        request = JSON.parse(line);
      } catch {
        socket.end();
        return;
      }
      const write = (response: Response) => { if (!socket.destroyed) socket.write(JSON.stringify(response) + "\n"); };
      if (request?.token !== token) {
        lines.close();
        socket.end(JSON.stringify({ id: request?.id, ok: false, error: "unauthorized" }) + "\n");
        return;
      }
      void (async () => dispatch(request.method, request.params))().then(
        result => write({ id: request.id, ok: true, result }),
        (error: Error) => write({ id: request.id, ok: false, error: error.message }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(name, resolve);
  });
  return () => new Promise<void>((resolve, reject) => {
    for (const socket of sockets) socket.destroy();
    server.close(error => error ? reject(error) : resolve());
  });
}

/** Waits for the answer as long as it takes, unless given a limit. */
export function pipeCall(name: string, token: string, method: string, params: unknown, timeoutMs?: number) {
  const request: Request = { id: randomUUID(), token, method, params };
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(name, () => socket.write(JSON.stringify(request) + "\n"));
    const lines = createInterface({ input: socket });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => fail(new Error(`办公室 ${timeoutMs / 1000} 秒内没有回应`)), timeoutMs);
    socket.on("error", fail);
    lines.on("error", fail);
    socket.once("close", () => {
      clearTimeout(timer);
      reject(new Error("Named Pipe 已关闭"));
    });
    lines.once("line", line => {
      socket.end();
      try {
        const response: Response = JSON.parse(line);
        if (response.id !== request.id) throw new Error("Named Pipe 响应编号不匹配");
        if (!response.ok) throw new Error(response.error);
        resolve(response.result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

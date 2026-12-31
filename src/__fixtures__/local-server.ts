/** HTTP servers on 127.0.0.1 for tests of the API clients. */
import http from "node:http";
import net, { AddressInfo } from "node:net";

export interface SeenRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface LocalServer {
  port: number;
  url: string;
  seen: SeenRequest[];
}

const closers: Array<() => Promise<void>> = [];

/** Close every server started since the last call. */
export async function closeServers(): Promise<void> {
  await Promise.all(closers.splice(0).map((close) => close()));
}

async function listen(server: net.Server): Promise<{ port: number; url: string }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, url: `http://127.0.0.1:${port}` };
}

export async function serve(
  handler: (request: SeenRequest, res: http.ServerResponse) => void,
): Promise<LocalServer> {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const request: SeenRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        // Exported spans are protobuf.
        body: text && req.headers["content-type"] !== "application/x-protobuf" ? JSON.parse(text) : undefined,
      };
      seen.push(request);
      handler(request, res);
    });
  });
  const address = await listen(server);
  closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { ...address, seen };
}

/**
 * Answers plain HTTP with a redirect to https on the same port, and counts the
 * TLS connections that follow. A TLS connection starts with byte 0x16; it is
 * closed there, so no certificate is needed.
 */
export async function serveHttpsUpgrade(status: number) {
  const connections = { plain: 0, tls: 0 };
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", (data) => {
      if (data[0] === 0x16) {
        connections.tls++;
        socket.destroy();
        return;
      }
      connections.plain++;
      const { port } = server.address() as AddressInfo;
      socket.end(
        `HTTP/1.1 ${status} Redirect\r\nLocation: https://127.0.0.1:${port}/moved\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    });
  });
  const address = await listen(server);
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { ...address, connections };
}

/**
 * A forward proxy. `seen` lists the plain requests (`GET http://host/path`) and
 * the tunnels asked for (`CONNECT host:443`). Tunnels are refused with a 502.
 */
export async function serveProxy(handler: (url: string, res: http.ServerResponse) => void = (_url, res) => res.end()) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => handler(req.url ?? "", res));
  });
  server.on("connect", (req, socket) => {
    seen.push(`CONNECT ${req.url}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  const address = await listen(server);
  closers.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { ...address, seen };
}

export function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ success: status < 400, data }));
}

export function redirect(res: http.ServerResponse, status: number, location: string): void {
  res.writeHead(status, { Location: location }).end();
}

/** Send JSON whitespace until the client goes away. Returns the bytes sent so far. */
export function sendEndlessBody(res: http.ServerResponse): () => number {
  const chunk = Buffer.alloc(1024 * 1024, " ");
  let sent = 0;
  res.writeHead(200, { "Content-Type": "application/json" });
  const write = () => {
    while (!res.destroyed) {
      sent += chunk.length;
      if (!res.write(chunk)) {
        res.once("drain", write);
        return;
      }
    }
  };
  write();
  return () => sent;
}

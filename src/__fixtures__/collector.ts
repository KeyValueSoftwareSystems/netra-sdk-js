/** A local endpoint that keeps what the SDK exports, for fixtures that run in their own process. */
import http from "node:http";
import { AddressInfo } from "node:net";

export interface Collector {
  url: string;
  headers: http.IncomingHttpHeaders[];
  /** How often a text occurs in everything received. Protobuf keeps strings readable. */
  count(text: string): number;
  /** Received spans with this name. */
  spans(name: string): number;
  close(): void;
}

export async function startCollector(answer = true): Promise<Collector> {
  const bodies: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    headers.push(req.headers);
    req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("latin1"));
      if (answer) res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const count = (text: string) => bodies.reduce((sum, body) => sum + body.split(text).length - 1, 0);
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/telemetry`,
    headers,
    count,
    // In the protobuf message the name is field 5, a string: 0x2a, its length, the text.
    spans: (name) => count(`\x2a${String.fromCharCode(name.length)}${name}`),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

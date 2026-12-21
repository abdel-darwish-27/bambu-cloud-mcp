import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

type Source = (signal: AbortSignal) => AsyncIterable<Buffer>;
type Frame = { jpeg: Buffer; sequence: number; received: number };

/** All tabs in this viewer share one pull loop. Pollers never queue frames. */
export class PreviewWatch {
  private latest?: Frame;
  private sequence = 0;
  private lease?: NodeJS.Timeout;
  private controller?: AbortController;
  private task?: Promise<void>;
  private state = "Connecting";
  private rate: 1 | 2;

  constructor(private source: Source, private fps: 1 | 2 = 2, private idleMs = 3000) {
    this.rate = fps;
  }

  poll() {
    clearTimeout(this.lease);
    this.lease = setTimeout(() => void this.stop(), this.idleMs);
    this.start();
    const frame = this.latest;
    const age = frame ? Math.round(performance.now() - frame.received) : 0;
    return { frame, age, rate: this.rate, state: age >= 3000 ? "Stale" : this.state };
  }

  private start() {
    if (this.task) return;
    this.controller = new AbortController();
    this.task = this.run(this.controller.signal).finally(() => {
      this.task = undefined;
      // A new viewer may have arrived while the old helper was shutting down.
      if (this.lease) this.start();
    });
  }

  async stop() {
    clearTimeout(this.lease);
    this.lease = undefined;
    this.controller?.abort();
    this.latest = undefined;
    this.state = "Connecting";
    await this.task;
  }

  private async run(signal: AbortSignal) {
    let retry = 1000;
    this.rate = this.fps;
    while (!signal.aborted) {
      let slow = 0, started = 0;
      try {
        for await (const jpeg of this.source(signal)) {
          if (signal.aborted) return;
          const now = performance.now();
          // An identical reply is not evidence of a newer picture, even after reconnecting.
          if (!this.latest?.jpeg.equals(jpeg)) {
            this.latest = { jpeg, received: now, sequence: ++this.sequence };
            this.state = "Watching";
            retry = 1000;
          } else if (now - this.latest.received >= 6000) break;
          slow = started > 0 && now - started > 500 ? slow + 1 : 0;
          if (slow >= 3) this.rate = 1;
          // Ignore cold startup. Don't try to catch up by issuing a burst.
          const elapsed = started ? now - started : 0;
          await sleep(Math.max(0, 1000 / this.rate - elapsed), undefined, { signal });
          started = performance.now();
        }
      } catch { /* Never relay plugin, connection or credential errors to the browser. */ }
      if (signal.aborted) return;
      this.state = this.latest ? "Reconnecting" : "No preview yet · Retrying";
      this.rate = 1;
      await sleep(retry, undefined, { signal }).catch(() => {});
      retry = Math.min(10000, retry * 2);
    }
  }
}

/** Explicitly launched, loopback only. No listener in the MCP server. */
export async function servePreview(watch: PreviewWatch, serial: string, idleMs = 120000) {
  // The exclusive loopback bind also prevents two commands driving the same printer.
  const port = 49152 + createHash("sha256").update(serial).digest().readUInt16BE() % 16384;
  const token = randomBytes(32).toString("hex");
  const html = readFileSync(new URL("../scripts/preview.html", import.meta.url));
  const host = "127.0.0.1:" + port;
  let idle: NodeJS.Timeout;
  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.method !== "GET" || req.headers.host !== host ||
        (req.headers.origin && req.headers.origin !== "http://" + host)) {
      res.writeHead(403).end();
    } else if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    } else if (req.url === "/frame" && req.headers.authorization === "Bearer " + token) {
      idle.refresh();
      const { frame, age, rate, state } = watch.poll();
      res.setHeader("X-Status", state);
      res.setHeader("X-Rate", rate);
      if (!frame || req.headers["x-after"] === String(frame.sequence)) {
        res.writeHead(204).end();
      } else {
        res.setHeader("X-Sequence", frame.sequence);
        res.setHeader("X-Received-Ms-Ago", age);
        res.setTimeout(3000, () => res.destroy());
        res.writeHead(200, { "Content-Type": "image/jpeg" }).end(frame.jpeg);
      }
    } else res.writeHead(403).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    clearTimeout(idle);
    server.close();
    server.closeAllConnections();
    closing = watch.stop();
    return closing;
  };
  idle = setTimeout(close, idleMs);
  return { url: "http://" + host + "/#" + token, close };
}

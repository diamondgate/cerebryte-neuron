// A Fetch Request sent to a listener as it is, over a socket of its own, and its answer as a Fetch
// Response. Raw node:http rather than fetch: undici rewrites or refuses a Content-Length it does
// not like, and the conformance suite sends some on purpose. The request's headers go as they are,
// a Content-Length included, and its body as it streams; without a Content-Length it is chunked.
// A body that ends short of the length it declares is followed by the end of the connection's
// sending side, as a client that stops part way, so that the listener sees it end.
//
// The answer's headers lose those that differ from one answer to the next for reasons of the
// connection or the clock alone (Date, and the hop-by-hop Connection, Keep-Alive and
// Transfer-Encoding), so that two answers compare by what the edge said.
import { type ClientRequest, request as httpRequest } from 'node:http';

/** The headers an answer is compared without. */
const VARYING = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

/** `request`, sent to the listener on `port` of 127.0.0.1, and its answer. */
export function send(port: number, request: Request): Promise<Response> {
  const url = new URL(request.url);
  // Given as a list, the headers go in order, and Node adds no Host of its own.
  const headers = ['host', `127.0.0.1:${port}`];
  request.headers.forEach((value, name) => headers.push(name, value));
  const declared = request.headers.get('content-length');
  const reader = request.body?.getReader();
  return new Promise<Response>((resolve, reject) => {
    const outgoing = httpRequest({
      host: '127.0.0.1',
      port,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers,
      agent: false,
    });
    outgoing.on('error', reject);
    // Sent at once, so that a body that never arrives does not hold back the headers too.
    outgoing.flushHeaders();
    outgoing.on('response', (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => {
        const answered = new Headers();
        const raw = incoming.rawHeaders;
        for (let index = 0; index + 1 < raw.length; index += 2) {
          const name = raw[index] ?? '';
          if (!VARYING.has(name.toLowerCase())) answered.append(name, raw[index + 1] ?? '');
        }
        resolve(
          new Response(request.method === 'HEAD' ? null : Buffer.concat(chunks), {
            status: incoming.statusCode ?? 0,
            headers: answered,
          }),
        );
        // The answer is whole: whatever of the body was not sent never will be.
        reader?.cancel().catch(() => undefined);
        outgoing.destroy();
      });
    });
    void (async () => {
      let written = 0;
      try {
        for (;;) {
          const next = await reader?.read();
          if (!next || next.done || outgoing.destroyed) break;
          written += next.value.byteLength;
          if (!outgoing.write(next.value)) await drainedOrClosed(outgoing);
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (outgoing.destroyed) return;
      outgoing.end(() => {
        if (declared !== null && /^[0-9]+$/.test(declared) && written < Number(declared)) {
          outgoing.socket?.end();
        }
      });
    })();
  });
}

/** Once `outgoing` can take more of its body, or has closed. */
function drainedOrClosed(outgoing: ClientRequest): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      outgoing.off('drain', go);
      outgoing.off('close', go);
      resolve();
    };
    outgoing.on('drain', go);
    outgoing.on('close', go);
  });
}

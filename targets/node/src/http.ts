// Core's edge over node:http, plain HTTP/1.1 only: TLS is a reverse proxy's or a tunnel's in front.
// Each request becomes a Fetch Request for the edge, with its socket's peer beside it, and the
// edge's answer is written back whole, with its length: every answer the edge gives is built in
// memory.
//
// The body streams to the edge as it arrives, no faster than the edge reads it, and core's own
// bounds decide how much of it is read. A body that does not arrive whole fails the edge's read of
// it, which the edge answers body_unreadable: one the client cut short or reset, or one the server
// gave up waiting for (requestTimeout).
//
// A request answered before its body arrived whole, refused part way or never read, is answered
// at once, and its exchange ends only once the rest of its body has been read and dropped: a
// connection closed with bytes unread is reset, and a reset can take the answer with it before the
// client reads it. A connection that stays open is then free for the client's next request. No
// more than DRAIN_LIMIT bytes are dropped; past them, or once requestTimeout passes, the
// connection is closed.
//
// What Node's parser refuses never reaches the edge. A Content-Length it cannot frame a body by is
// answered as the edge answers it, with the Problem body_unreadable, or body_too_large for one of
// digits alone too large to read (the edge's rule), whatever the path, so it says nothing of
// which fleets are served; a request too slow to arrive is answered 408, headers too large 431,
// and anything else 400, with no body. Each closes its connection, and is counted in
// http_errors_total by its kind, never by anything it sent. A request the parser fails part way,
// once the edge is answering it, gets the edge's answer and then its connection closes. So does
// one the Fetch API cannot carry, a target in absolute form or a method such as TRACE, answered
// 400 with no body, and every answer given while the server shuts down.
//
// These answers come before the edge's checks, its address limit included: a request the parser
// refuses costs its sender a connection, and the edge nothing.
import { STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { errorName, type HttpError } from '@cerebryte-neuron/core';

/** What the edge is given beside each request. */
export interface SocketEnv {
  /** The socket's peer, as Node gives it. */
  readonly peer: string | undefined;
}

/** The edge, as core's createApp makes it. */
export type Edge = (request: Request, env: SocketEnv) => Response | Promise<Response>;

/** What serveEdge needs besides the server and the edge. */
export interface EdgeServing {
  /** Counts a request the server refused or cut short before the edge answered it. */
  readonly count: (error: HttpError) => void;
  /** Whether the server is shutting down, so that each answer closes its connection. */
  readonly closing: () => boolean;
}

/** The origin every request's URL is given: one that never resolves (RFC 6761). */
const ORIGIN = 'http://neuron.invalid';

/** How much of a body may wait for the edge to read it. */
const BODY_HIGH_WATER_MARK = 64 << 10;

/** The most body bytes dropped after an answer: more than any body the edge takes. */
const DRAIN_LIMIT = 8 << 20;

/** How long a connection refused by the parser stays to deliver its answer before it is closed. */
const LINGER_MS = 2_000;

/** A request the edge is answering, whose body may yet fail. */
interface Exchange {
  /** Fails the request's body, should the edge still be reading it, and closes after the answer. */
  fail(): void;
}

/** Serves `edge` on `server`. */
export function serveEdge(server: Server, edge: Edge, { count, closing }: EdgeServing): void {
  /** The request each connection's parser is on, while the edge answers it. */
  const exchanges = new WeakMap<Socket, Exchange>();
  /** The connections dropping the rest of a body after its answer. */
  const draining = new WeakSet<Socket>();

  server.on('request', (incoming: IncomingMessage, res: ServerResponse) => {
    answer(incoming, res).catch((error: unknown) => {
      // Writing the answer failed: the connection cannot be trusted to carry another.
      console.error('neuron_internal_error', errorName(error));
      incoming.socket.destroy();
    });
  });

  server.on('clientError', (error: Error, socket: Socket) => {
    const kind = httpError(error);
    count(kind);
    const exchange = exchanges.get(socket);
    if (exchange) {
      exchange.fail();
      if (kind === 'reset') socket.destroy();
      return;
    }
    if (kind === 'reset' || draining.has(socket) || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end(refusal(kind, error));
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  });

  async function answer(incoming: IncomingMessage, res: ServerResponse): Promise<void> {
    const socket = incoming.socket;
    const method = incoming.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : bodyOf(incoming);
    let failed = false;
    const exchange: Exchange = {
      fail() {
        failed = true;
        body?.fail();
      },
    };
    exchanges.set(socket, exchange);
    res.on('error', () => undefined);
    let status: number;
    let headers: Headers | undefined;
    let payload: Uint8Array | undefined;
    try {
      const request = toRequest(incoming, method, body?.stream);
      try {
        const response = await edge(request, { peer: socket.remoteAddress });
        status = response.status;
        headers = response.headers;
        payload = response.body ? new Uint8Array(await response.arrayBuffer()) : undefined;
      } catch (error) {
        // The error's name only, as the edge logs its own: its message could carry the request.
        console.error('neuron_internal_error', errorName(error));
        status = 500;
      }
    } catch {
      // A request the Fetch API cannot carry: a target not of the origin form, or a method it
      // forbids, such as TRACE.
      count('other');
      status = 400;
    }
    if (exchanges.get(socket) === exchange) exchanges.delete(socket);
    if (res.destroyed || socket.destroyed) return;
    const close = failed || closing() || headers === undefined;
    res.statusCode = status;
    headers?.forEach((value, name) => res.setHeader(name, value));
    if (method !== 'HEAD') res.setHeader('content-length', payload?.byteLength ?? 0);
    if (close) res.setHeader('connection', 'close');
    // A body the parser failed will not arrive whole, so there is nothing to drain.
    if (failed || incoming.complete) {
      res.end(payload);
      return;
    }
    body?.release();
    if (payload) res.write(payload);
    else res.flushHeaders();
    drain(incoming, socket, () => res.end());
  }

  /**
   * Reads and drops the rest of `incoming`'s body, then calls `done`; closes the connection
   * instead once more than DRAIN_LIMIT bytes are dropped.
   */
  function drain(incoming: IncomingMessage, socket: Socket, done: () => void): void {
    draining.add(socket);
    let dropped = 0;
    incoming.on('data', (chunk: Buffer) => {
      dropped += chunk.byteLength;
      if (dropped > DRAIN_LIMIT) socket.destroy();
    });
    incoming.once('end', () => {
      draining.delete(socket);
      done();
    });
    incoming.resume();
  }
}

/** A request's body as the edge reads it. */
interface Body {
  readonly stream: ReadableStream<Uint8Array>;
  /** Errors the stream, unless the parser has read the body whole. */
  fail(): void;
  /** Stops taking the body into the stream, for it to be drained. */
  release(): void;
}

/**
 * `incoming`'s body as a stream the edge reads at its own pace: no more than
 * BODY_HIGH_WATER_MARK bytes wait for it. It errors when the body does not arrive whole, and when
 * failed before it has; cancelled, it stops taking the body, as when released.
 */
function bodyOf(incoming: IncomingMessage): Body {
  let open = true;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onData = (chunk: Buffer) => {
    controller?.enqueue(chunk);
    if ((controller?.desiredSize ?? 0) <= 0) incoming.pause();
  };
  const detach = () => {
    open = false;
    incoming.off('data', onData);
    incoming.off('end', onEnd);
    incoming.off('close', fail);
    incoming.off('error', fail);
  };
  function onEnd() {
    detach();
    controller?.close();
  }
  function fail() {
    // A body the parser has read whole stands, though its end is yet to reach the stream: what
    // failed is what came after it on the connection.
    if (!open || incoming.complete) return;
    detach();
    controller?.error(new Error('the request body did not arrive whole'));
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        incoming.on('data', onData);
        incoming.on('end', onEnd);
        // A body that closes before it ends was cut short; its error is the same.
        incoming.on('close', fail);
        incoming.on('error', fail);
      },
      pull() {
        incoming.resume();
      },
      cancel() {
        detach();
        incoming.pause();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: BODY_HIGH_WATER_MARK }),
  );
  return { stream, fail, release: detach };
}

/**
 * `incoming` as a Fetch Request: its target, which must be of the origin form, on ORIGIN, its
 * method, its headers in order, and `body`, which GET and HEAD never have. Throws for a request
 * the Fetch API cannot carry.
 */
function toRequest(
  incoming: IncomingMessage,
  method: string,
  body: ReadableStream<Uint8Array> | undefined,
): Request {
  const target = incoming.url ?? '';
  if (!target.startsWith('/')) throw new RangeError('not a target of the origin form');
  const headers = new Headers();
  const raw = incoming.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    headers.append(raw[index] ?? '', raw[index + 1] ?? '');
  }
  return new Request(`${ORIGIN}${target}`, {
    method,
    headers,
    ...(body ? { body, duplex: 'half' } : {}),
  });
}

/** What kind of error Node's HTTP server met. */
function httpError(error: Error & { code?: unknown }): HttpError {
  switch (error.code) {
    case 'HPE_INVALID_CONTENT_LENGTH':
    case 'HPE_UNEXPECTED_CONTENT_LENGTH':
      return 'content_length';
    case 'HPE_INVALID_EOF_STATE':
      return 'incomplete';
    case 'ERR_HTTP_REQUEST_TIMEOUT':
      return 'timeout';
    case 'HPE_HEADER_OVERFLOW':
      return 'header_overflow';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'reset';
    default:
      return 'other';
  }
}

/** The answer to a request the parser refused, as bytes to write to its socket. */
function refusal(kind: HttpError, error: Error & { reason?: unknown }): string {
  if (kind === 'content_length') {
    // Of digits alone, too large for the parser to read: too large for the edge, as its rule has.
    const tooLarge = error.reason === 'Content-Length overflow';
    const body = JSON.stringify({ reason: tooLarge ? 'body_too_large' : 'body_unreadable' });
    return head(tooLarge ? 413 : 400, ['content-type: application/json'], body.length) + body;
  }
  const status = kind === 'timeout' ? 408 : kind === 'header_overflow' ? 431 : 400;
  return head(status, [], 0);
}

/** A status line and headers, closing the connection, for a body of `length` bytes. */
function head(status: number, headers: readonly string[], length: number): string {
  return [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}`,
    `date: ${new Date().toUTCString()}`,
    'connection: close',
    ...headers,
    `content-length: ${length}`,
    '',
    '',
  ].join('\r\n');
}

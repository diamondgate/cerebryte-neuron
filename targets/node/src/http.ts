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
// refuses costs its sender a connection, and the edge nothing. A refusal that would overtake an
// answer still being given on its connection, to a request pipelined before it, waits for it.
//
// Every request reaches the edge with its connection's peer, taken as the connection is accepted,
// for the address limits to key: a connection whose peer is not an address, as when it was reset
// before it was accepted, is closed unanswered, and never reaches the edge without one.
//
// The body bytes taken in for the edge are held to BODY_BUDGET in all. Each request's body is
// charged its bytes as they arrive, never the length it declares, so a sender that sends nothing
// costs nothing, and its charge returns once the edge has answered it. Past the budget, a body
// waits, its connection no longer read (backpressure), each such body counted once as
// body_budget, and every body waiting is let on again as soon as the bytes held fall below the
// budget. The body charged first among those holding bytes never waits, so that some body always
// completes and frees its bytes: the bodies cannot all wait on each other. A body so waits only
// while the bodies holding the budget are read and answered, the first of them never waiting and
// each bounded by requestTimeout should its sender stall. A body that waits once the parser has
// read all of it is past requestTimeout itself, and waits on theirs alone.
//
// The bodies hold at most the budget, one chunk more for each body being read, and the one that
// never waits, which the edge's own bound on a body holds to a frame. Bytes Node has read for a
// connection no longer read, at most one read and its stream's high water mark, are not charged.
// The bytes held are told as they change, for the gauge http_body_held_bytes.
//
// Transfer-Encoding is Node's to parse, and the proxy's in front too: the proxy must send the
// binary one framing of each body it forwards, normalizing Transfer-Encoding, so that the two
// never read one request two ways. A guide to running the binary behind a proxy must say so.
import { STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { errorName, type HttpError, isPeerAddress } from '@cerebryte-neuron/core';

/** What the edge is given beside each request. */
export interface SocketEnv {
  /** The connection's peer, as Node gave it when the connection was accepted. */
  readonly peer: string;
}

/** The edge, as core's createApp makes it. */
export type Edge = (request: Request, env: SocketEnv) => Response | Promise<Response>;

/** What serveEdge needs besides the server and the edge. */
export interface EdgeServing {
  /** Counts a request the server refused or cut short before the edge answered it. */
  readonly count: (error: HttpError) => void;
  /** Whether the server is shutting down, so that each answer closes its connection. */
  readonly closing: () => boolean;
  /** Tells the body bytes held against the budget, each time they change. */
  readonly held: (bytes: number) => void;
  /** The most body bytes held at once, BODY_BUDGET unless given: tests give a smaller one. */
  readonly bodyBudget?: number;
}

/** What serveEdge gives back. */
export interface ServedEdge {
  /** Closes every connection with no request being answered on it, for a server shutting down. */
  closeIdle(): void;
}

/** The origin every request's URL is given: one that never resolves (RFC 6761). */
const ORIGIN = 'http://neuron.invalid';

/** How much of a body may wait for the edge to read it. */
const BODY_HIGH_WATER_MARK = 64 << 10;

/**
 * The most body bytes the requests being read hold at once, but for what the budget's comment
 * allows past it: 128 MiB, some 30 frames of the largest size, for a small host. The edge's buffer
 * for a body holds at most twice what has arrived, and three times while it grows, so the bodies
 * cost at most about twice the budget, and briefly more; measured, 100 frames stalled near their
 * end held the budget with a process of about 275 MB in all, the bytes Node holds for each
 * connection included.
 */
const BODY_BUDGET = 128 << 20;

/** The most body bytes dropped after an answer: more than any body the edge takes. */
const DRAIN_LIMIT = 8 << 20;

/** How long a connection refused by the parser stays to deliver its answer before it is closed. */
const LINGER_MS = 2_000;

/** A request the edge is answering, whose body may yet fail. */
interface Exchange {
  readonly incoming: IncomingMessage;
  /** Fails the request's body, should the edge still be reading it, and closes after the answer. */
  fail(): void;
}

/** What serveEdge keeps of one connection. */
interface Connection {
  /** Its peer, as Node gave it when it was accepted. */
  readonly peer: string | undefined;
  /** How many of its answers are yet to be given whole. */
  unfinished: number;
  /** The request last parsed on it, while the edge answers it. */
  exchange?: Exchange;
  /** Whether it is dropping the rest of a body after its answer. */
  draining: boolean;
  /** The parser's refusal, waiting for the answers before it. */
  refusal?: string;
}

/** What answer() writes. */
interface Answer {
  readonly status: number;
  readonly headers?: Headers;
  readonly payload?: Uint8Array;
  /** Whether the connection closes after it. */
  readonly close: boolean;
  /** Whether the parser failed the request's body, so that it will never arrive whole. */
  readonly failed: boolean;
}

/** Serves `edge` on `server`. */
export function serveEdge(
  server: Server,
  edge: Edge,
  { count, closing, held, bodyBudget: limit = BODY_BUDGET }: EdgeServing,
): ServedEdge {
  const connections = new Map<Socket, Connection>();
  const budget = bodyBudget(limit, () => count('body_budget'), held);

  server.on('connection', (socket: Socket) => {
    connections.set(socket, { peer: socket.remoteAddress, unfinished: 0, draining: false });
    socket.once('close', () => connections.delete(socket));
  });

  server.on('request', (incoming: IncomingMessage, res: ServerResponse) => {
    const socket = incoming.socket;
    const connection = connections.get(socket);
    if (connection === undefined) {
      socket.destroy();
      return;
    }
    connection.unfinished++;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      connection.unfinished--;
      if (connection.unfinished === 0 && connection.refusal !== undefined) {
        refuse(socket, connection.refusal);
      }
    };
    res.once('finish', finish);
    res.once('close', finish);
    answer(incoming, res, connection).catch((error: unknown) => {
      // Writing the answer failed: the connection cannot be trusted to carry another.
      console.error('neuron_internal_error', errorName(error));
      socket.destroy();
    });
  });

  server.on('clientError', (error: Error, socket: Socket) => {
    const kind = httpError(error);
    count(kind);
    const connection = connections.get(socket);
    // The parser is on the request the edge is answering until it has read that request whole;
    // after, what it failed is a request of its own.
    if (connection?.exchange && !connection.exchange.incoming.complete) {
      connection.exchange.fail();
      if (kind === 'reset') socket.destroy();
      return;
    }
    if (kind === 'reset' || connection?.draining || !socket.writable) {
      socket.destroy();
      return;
    }
    if (connection && connection.unfinished > 0) {
      connection.refusal = refusal(kind, error);
      return;
    }
    refuse(socket, refusal(kind, error));
  });

  async function answer(
    incoming: IncomingMessage,
    res: ServerResponse,
    connection: Connection,
  ): Promise<void> {
    const socket = incoming.socket;
    res.on('error', () => undefined);
    const peer = connection.peer;
    if (peer === undefined || !isPeerAddress(peer)) {
      count('reset');
      socket.destroy();
      return;
    }
    const method = incoming.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : bodyOf(incoming, budget);
    let failed = false;
    const exchange: Exchange = {
      incoming,
      fail() {
        failed = true;
        body?.fail();
      },
    };
    connection.exchange = exchange;
    let result: Omit<Answer, 'failed'>;
    try {
      const request = toRequest(incoming, method, body?.stream);
      try {
        const response = await edge(request, { peer });
        const payload = response.body ? new Uint8Array(await response.arrayBuffer()) : undefined;
        result = {
          status: response.status,
          headers: response.headers,
          ...(payload ? { payload } : {}),
          close: false,
        };
      } catch (error) {
        // The error's name only, as the edge logs its own: its message could carry the request.
        console.error('neuron_internal_error', errorName(error));
        result = { status: 500, close: true };
      }
    } catch {
      // A request the Fetch API cannot carry: a target not of the origin form, or a method it
      // forbids, such as TRACE.
      count('other');
      result = { status: 400, close: true };
    }
    // The edge has read all it reads of the body, and what it read is gone with its answer.
    if (body) {
      body.stop();
      budget.release(body);
    }
    if (connection.exchange === exchange) delete connection.exchange;
    write(incoming, res, { ...result, close: result.close || failed, failed });
  }

  /**
   * Writes `answer`. A body not yet arrived whole is drained before the exchange ends, unless the
   * parser failed it, when it never will.
   */
  function write(
    incoming: IncomingMessage,
    res: ServerResponse,
    { status, headers, payload, close, failed }: Answer,
  ): void {
    const socket = incoming.socket;
    const connection = connections.get(socket);
    if (res.destroyed || socket.destroyed || connection === undefined) return;
    res.statusCode = status;
    headers?.forEach((value, name) => res.setHeader(name, value));
    if (incoming.method !== 'HEAD') res.setHeader('content-length', payload?.byteLength ?? 0);
    if (close || closing()) res.setHeader('connection', 'close');
    if (failed || incoming.complete) {
      res.end(payload);
      return;
    }
    if (payload) res.write(payload);
    else res.flushHeaders();
    drain(incoming, socket, connection, () => res.end());
  }

  /**
   * Reads and drops the rest of `incoming`'s body, then calls `done`; closes the connection
   * instead once more than DRAIN_LIMIT bytes are dropped.
   */
  function drain(
    incoming: IncomingMessage,
    socket: Socket,
    connection: Connection,
    done: () => void,
  ): void {
    connection.draining = true;
    let dropped = 0;
    incoming.on('data', (chunk: Buffer) => {
      dropped += chunk.byteLength;
      if (dropped > DRAIN_LIMIT) socket.destroy();
    });
    incoming.once('end', () => {
      connection.draining = false;
      done();
    });
    incoming.resume();
  }

  return {
    closeIdle() {
      for (const [socket, { unfinished }] of connections) if (unfinished === 0) socket.destroy();
    },
  };
}

/** Writes the parser's refusal to `socket` and closes it, giving the answer time to arrive. */
function refuse(socket: Socket, bytes: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  socket.end(bytes);
  setTimeout(() => socket.destroy(), LINGER_MS).unref();
}

/**
 * The body bytes taken in for the edge, against a budget: each body is charged as its bytes
 * arrive, and released once the edge has answered it. A body waits only while the budget does not
 * admit it: whatever lets it on again wakes it.
 */
interface BodyBudget {
  /** Charges `body` `bytes` more. */
  charge(body: Body, bytes: number): void;
  /** Whether `body` may take more: the budget has room, or it holds bytes longest of all. */
  admits(body: Body): boolean;
  /** Calls `wake` once `body` may take more, counting the body the first time it waits. */
  wait(body: Body, wake: () => void): void;
  /** Returns all `body` was charged, and wakes every body that then may take more. */
  release(body: Body): void;
}

/**
 * A budget of `limit` bytes, calling `waited` for each body the first time it waits, and `told`
 * with the bytes held each time they change.
 */
function bodyBudget(limit: number, waited: () => void, told: (bytes: number) => void): BodyBudget {
  let held = 0;
  /** The bodies charged, by what they hold, in the order they were first charged. */
  const holders = new Map<Body, number>();
  /** The bodies waiting, in the order they began to. */
  const waiting = new Map<Body, () => void>();
  const counted = new WeakSet<Body>();
  const admits = (body: Body) => held < limit || holders.keys().next().value === body;
  return {
    charge(body, bytes) {
      holders.set(body, (holders.get(body) ?? 0) + bytes);
      held += bytes;
      told(held);
    },
    admits,
    wait(body, wake) {
      waiting.set(body, wake);
      if (counted.has(body)) return;
      counted.add(body);
      waited();
    },
    release(body) {
      waiting.delete(body);
      const bytes = holders.get(body);
      if (bytes !== undefined) {
        held -= bytes;
        holders.delete(body);
        told(held);
      }
      // Every body the budget now admits, each to take a chunk or so before it is checked again;
      // the bodies holding bytes only grow, and only a release lets a body on, so none is missed.
      for (const [next, wake] of [...waiting]) {
        if (!admits(next)) continue;
        waiting.delete(next);
        wake();
      }
    },
  };
}

/** A request's body as the edge reads it. */
interface Body {
  readonly stream: ReadableStream<Uint8Array>;
  /** Errors the stream, should its end not have reached it. */
  fail(): void;
  /** Stops taking the body into the stream, for it to be drained. */
  stop(): void;
}

/**
 * `incoming`'s body as a stream the edge reads at its own pace, charged to `budget` as it
 * arrives: no more than BODY_HIGH_WATER_MARK bytes wait for the edge, and none are taken while
 * the budget does not admit it, until the budget wakes the body. It errors when failed, or
 * closed, before its end reached it; cancelled, it stops taking the body, as when stopped.
 */
function bodyOf(incoming: IncomingMessage, budget: BodyBudget): Body {
  let open = true;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** Reads the connection on while the edge wants more and the budget admits it. */
  const flow = () => {
    if (!open) return;
    if ((controller?.desiredSize ?? 0) <= 0) {
      incoming.pause();
    } else if (budget.admits(body)) {
      incoming.resume();
    } else {
      incoming.pause();
      budget.wait(body, flow);
    }
  };
  const onData = (chunk: Buffer) => {
    controller?.enqueue(chunk);
    budget.charge(body, chunk.byteLength);
    flow();
  };
  const detach = () => {
    open = false;
    incoming.off('data', onData);
    incoming.off('end', onEnd);
    incoming.off('close', cut);
    incoming.off('error', cut);
  };
  function onEnd() {
    detach();
    controller?.close();
  }
  /** Errors the stream, should its end not have reached it. */
  function cut() {
    if (!open) return;
    detach();
    controller?.error(new Error('the request body did not arrive whole'));
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        incoming.on('data', onData);
        incoming.on('end', onEnd);
        // A body that closes before its end reached the stream never will: whether cut short, or
        // read whole by the parser and lost with its connection before the edge read it.
        incoming.on('close', cut);
        incoming.on('error', cut);
      },
      pull: flow,
      cancel() {
        detach();
        incoming.pause();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: BODY_HIGH_WATER_MARK }),
  );
  const body: Body = { stream, fail: cut, stop: detach };
  return body;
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

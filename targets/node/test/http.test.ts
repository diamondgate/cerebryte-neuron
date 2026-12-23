// The bridge from node:http to an edge (serveEdge), with stub edges, over real sockets: what it
// does as the edge is slow, and what the server reads of a body it drops. What it gives the real
// edge is server.test.ts's and conformance.test.ts's.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type Edge, serveEdge } from '../src/http.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/**
 * `edge`, served on loopback, with the errors counted, and the requests and body bytes held; its
 * bodies held to `bodyBudget` bytes, when given.
 */
async function serve(edge: Edge, bodyBudget?: number) {
  const server = createServer();
  const counted: string[] = [];
  let held = 0;
  let most = 0;
  let requests = 0;
  server.on('request', () => requests++);
  serveEdge(server, edge, {
    count: (error) => counted.push(error),
    closing: () => false,
    held: (bytes) => {
      held = bytes;
      most = Math.max(most, bytes);
    },
    ...(bodyBudget === undefined ? {} : { bodyBudget }),
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    server,
    port,
    counted,
    held: () => held,
    mostHeld: () => most,
    requests: () => requests,
  };
}

/** An edge that reads each body whole and answers its length, or, for /early, answers unread. */
const reading: Edge = async (request) => {
  if (new URL(request.url).pathname === '/early') return new Response('early', { status: 413 });
  try {
    return new Response(String((await request.arrayBuffer()).byteLength));
  } catch {
    return new Response('unread', { status: 400 });
  }
};

/** A request for `path` with a body of `length` bytes, its head and body as one buffer. */
const post = (path: string, length: number, body = length) =>
  Buffer.concat([
    Buffer.from(`POST ${path} HTTP/1.1\r\nhost: a\r\ncontent-length: ${length}\r\n\r\n`),
    Buffer.alloc(body),
  ]);

/** Until `check` holds, or `ms` have passed. */
async function until(check: () => boolean, ms = 2_000): Promise<void> {
  for (const started = performance.now(); !check(); await wait(5)) {
    if (performance.now() - started > ms) throw new Error('it never held');
  }
}

/** A socket to `port`, everything it receives, and once it closes. */
function raw(port: number) {
  const socket = connect(port, '127.0.0.1');
  let received = '';
  socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')));
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.on('close', () => resolve()));
  return { socket, closed, received: () => received };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a refusal on a connection still answering', () => {
  it('waits for the answers before it, in order', async () => {
    const { port, counted } = await serve(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/slow') await wait(300);
      return new Response(path);
    });
    const connection = raw(port);
    connection.socket.write(
      'GET /slow HTTP/1.1\r\nhost: a\r\n\r\nGET /fast HTTP/1.1\r\nhost: a\r\n\r\n',
    );
    await wait(100);
    connection.socket.write('BOGUS\r\n\r\n');
    await connection.closed;
    const answers = connection.received().split(/(?=HTTP\/1\.1 )/);
    expect(answers.map((answer) => answer.split('\r\n')[0])).toStrictEqual([
      'HTTP/1.1 200 OK',
      'HTTP/1.1 200 OK',
      'HTTP/1.1 400 Bad Request',
    ]);
    expect(answers[0]?.endsWith('/slow')).toBe(true);
    expect(answers[1]?.endsWith('/fast')).toBe(true);
    expect(counted).toStrictEqual(['other']);
  });

  it('is of the request after one read whole, which is answered as ever', async () => {
    const { port, counted } = await serve(async (request) => {
      await wait(50);
      return new Response(await request.text());
    });
    const connection = raw(port);
    connection.socket.write(
      'POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 4\r\n\r\nbody' +
        'GET /y HTTP/1.1\r\nhost: a\r\ncontent-length: abc\r\n\r\n',
    );
    await connection.closed;
    const [first, second, ...rest] = connection.received().split(/(?=HTTP\/1\.1 )/);
    expect(first).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(first).not.toMatch(/connection: close/i);
    expect(first?.endsWith('\r\n\r\nbody')).toBe(true);
    expect(second).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(second?.endsWith('{"reason":"body_unreadable"}')).toBe(true);
    expect(rest).toStrictEqual([]);
    expect(counted).toStrictEqual(['content_length']);
  });
});

describe('a body read whole by the parser', () => {
  it("fails the edge's read once its connection is gone before the edge read it", async () => {
    let read: (outcome: string) => void = () => undefined;
    const outcome = new Promise<string>((resolve) => (read = resolve));
    let go: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => (go = resolve));
    const { server, port } = await serve(async (request) => {
      await ready;
      try {
        read(`read ${(await request.arrayBuffer()).byteLength}`);
      } catch {
        read('failed');
      }
      return new Response(null);
    });
    let incoming: IncomingMessage | undefined;
    server.on('request', (message: IncomingMessage) => (incoming = message));
    const connection = raw(port);
    // As much as waits for the edge: the stream stops taking the body, whatever the reads were.
    const filling = 64 << 10;
    // Less than the request's own buffer takes before Node stops reading: the parser reads it
    // whole, and its end waits behind it.
    const tail = 1_000;
    connection.socket.write(
      `POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: ${filling + tail}\r\n\r\n`,
    );
    connection.socket.write(Buffer.alloc(filling));
    await until(() => incoming?.isPaused() === true);
    connection.socket.write(Buffer.alloc(tail));
    await until(() => incoming?.complete === true);
    expect(incoming?.readableEnded).toBe(false);
    const gone = new Promise((resolve) => incoming?.once('close', resolve));
    incoming?.socket.destroy();
    await gone;
    go();
    const result = await Promise.race([outcome, wait(2_000).then(() => 'pending')]);
    expect(result).toBe('failed');
  });
});

describe('the body bytes held', () => {
  const MiB = 1 << 20;

  it('are only those sent: senders that send nothing hold none, and others are read', async () => {
    const { port, held, requests, counted } = await serve(reading);
    const silent = [
      ...Array.from({ length: 51 }, () => 'transfer-encoding: chunked'),
      `content-length: ${MiB}`,
      `content-length: ${5 * MiB}`,
    ].map((framing) => {
      const connection = raw(port);
      connection.socket.write(`POST /x HTTP/1.1\r\nhost: a\r\n${framing}\r\n\r\n`);
      return connection;
    });
    await until(() => requests() === silent.length);
    expect(held()).toBe(0);
    const sent = raw(port);
    sent.socket.write(post('/x', 16 << 10));
    await until(() => sent.received().endsWith('\r\n\r\n16384'));
    expect(counted).toStrictEqual([]);
    expect(held()).toBe(0);
    for (const connection of [...silent, sent]) connection.socket.destroy();
  });

  it('are held to 128 MiB, but for a chunk a body and the body held longest, with no deadlock', async () => {
    const { port, held, mostHeld, counted } = await serve(reading);
    const length = 4 * MiB;
    const first = length - 256 * 1024;
    const budget = 128 * MiB;
    const bodies = 40;
    const request = post('/x', length);
    const connections = Array.from({ length: bodies }, () => raw(port));
    // Part of every body, more than the budget in all: each body holds bytes, and waits for more.
    for (const { socket } of connections)
      socket.write(request.subarray(0, request.length - 256 * 1024));
    await until(() => held() >= budget, 30_000);
    expect(bodies * first).toBeGreaterThan(budget);
    // The rest: each body is read in the end, as the one held longest never waits.
    for (const { socket } of connections)
      socket.write(request.subarray(request.length - 256 * 1024));
    const answers = await Promise.all(
      connections.map(async (connection) => {
        await until(() => connection.received().endsWith(`\r\n\r\n${length}`), 30_000);
        connection.socket.destroy();
        return connection.received().split('\r\n')[0];
      }),
    );
    expect(answers).toStrictEqual(answers.map(() => 'HTTP/1.1 200 OK'));
    expect(mostHeld()).toBeLessThanOrEqual(budget + length + bodies * (64 << 10));
    // Each body made to wait is counted once.
    const waited = counted.filter((error) => error === 'body_budget').length;
    expect(waited).toBeGreaterThan(0);
    expect(waited).toBeLessThanOrEqual(bodies);
    expect(counted.filter((error) => error !== 'body_budget')).toStrictEqual([]);
    await until(() => held() === 0);
  }, 60_000);

  it('let every body waiting on again once the budget has room, a body that holds none too', async () => {
    const budget = MiB;
    const { port, held, counted } = await serve(reading, budget);
    const waited = () => counted.filter((error) => error === 'body_budget').length;
    // A body that holds the budget, and waits for the rest of its bytes.
    const holding = raw(port);
    holding.socket.write(post('/x', 3 * MiB, budget + 200_000));
    await until(() => held() >= budget);
    // Bodies that wait before they send a byte, more than a chunk of room each would wake.
    const silent = Array.from({ length: 40 }, () => {
      const connection = raw(port);
      connection.socket.write('POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: 1000\r\n\r\n');
      return connection;
    });
    await until(() => waited() === silent.length);
    // Its bytes arrive while it waits: Node holds them, and the budget charges it nothing.
    const last = silent.at(-1);
    last?.socket.write(Buffer.alloc(1000));
    holding.socket.destroy();
    await until(() => held() === 0);
    await until(() => last?.received().endsWith('\r\n\r\n1000') === true);
    // And one that sends only now.
    silent[0]?.socket.write(Buffer.alloc(1000));
    await until(() => silent[0]?.received().endsWith('\r\n\r\n1000') === true);
    for (const connection of silent) connection.socket.destroy();
  });

  it.each([
    ['reset part way', (socket: Socket) => socket.resetAndDestroy()],
    ['ended part way', (socket: Socket) => socket.end()],
    ['closed part way', (socket: Socket) => socket.destroy()],
  ])('return to none once a body is %s', async (_, stop) => {
    const { port, held, requests } = await serve(reading);
    const connection = raw(port);
    connection.socket.write(post('/x', MiB, 256 << 10));
    await until(() => requests() === 1 && held() > 0);
    stop(connection.socket);
    await until(() => held() === 0);
  });

  it('return to none once the edge answers a body unread, or pipelined, or refused after', async () => {
    const { port, held, requests } = await serve(reading);
    const early = raw(port);
    early.socket.write(post('/early', MiB, 256 << 10));
    await until(() => early.received().endsWith('early'));
    const pipelined = raw(port);
    pipelined.socket.write(
      Buffer.concat([post('/x', 1000), post('/x', 2000), Buffer.from('BOGUS\r\n\r\n')]),
    );
    await pipelined.closed;
    expect(pipelined.received()).toMatch(/\r\n\r\n1000HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\n2000HTTP/);
    const badChunk = raw(port);
    badChunk.socket.write(
      'POST /x HTTP/1.1\r\nhost: a\r\ntransfer-encoding: chunked\r\n\r\n10\r\n0123456789abcdef\r\nzz\r\n',
    );
    await badChunk.closed;
    expect(requests()).toBe(4);
    await until(() => held() === 0);
    early.socket.destroy();
  });
});

describe('a body the edge answers before it arrives', () => {
  it('is read no further than 8 MiB past the answer before its connection is closed', async () => {
    const { server, port } = await serve(() => new Response('early', { status: 413 }));
    let accepted: Socket | undefined;
    server.on('connection', (socket: Socket) => (accepted = socket));
    const connection = raw(port);
    const head = `POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: ${2 ** 40}\r\n\r\n`;
    connection.socket.write(head);
    const chunk = Buffer.alloc(64 << 10);
    let sent = 0;
    // As much as it takes, whatever the buffers between the two sockets hold.
    while (!connection.socket.destroyed && sent < 256 << 20) {
      if (!connection.socket.write(chunk)) await drainedOrClosed(connection.socket);
      sent += chunk.length;
    }
    await connection.closed;
    expect(connection.received()).toMatch(/^HTTP\/1\.1 413 /);
    const read = (accepted?.bytesRead ?? 0) - head.length;
    expect(read).toBeGreaterThan(8 << 20);
    // At most one read past the limit.
    expect(read).toBeLessThanOrEqual((8 << 20) + (1 << 20));
  });
});

function drainedOrClosed(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const go = () => {
      socket.off('drain', go);
      socket.off('close', go);
      resolve();
    };
    socket.on('drain', go);
    socket.on('close', go);
  });
}

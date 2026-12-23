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

/** `edge`, served on loopback, with the errors counted. */
async function serve(edge: Edge) {
  const server = createServer();
  const counted: string[] = [];
  serveEdge(server, edge, { count: (error) => counted.push(error), closing: () => false });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { server, port, counted };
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
    // Past what waits for the edge, so that the stream stops taking it and its end waits too; in
    // reads of 64 KiB the parser still has it all before it stops reading.
    const length = 150_000;
    connection.socket.write(
      Buffer.concat([
        Buffer.from(`POST /x HTTP/1.1\r\nhost: a\r\ncontent-length: ${length}\r\n\r\n`),
        Buffer.alloc(length),
      ]),
    );
    const waiting = () => incoming?.complete === true && !incoming.readableEnded;
    for (let tries = 0; tries < 100 && !waiting(); tries++) await wait(10);
    expect(waiting()).toBe(true);
    const gone = new Promise((resolve) => incoming?.once('close', resolve));
    incoming?.socket.destroy();
    await gone;
    go();
    const result = await Promise.race([outcome, wait(2_000).then(() => 'pending')]);
    expect(result).toBe('failed');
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

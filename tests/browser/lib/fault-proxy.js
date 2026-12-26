// Fault-injecting HTTP proxy for listener recovery browser tests.
//
// The browser talks to this proxy instead of the control container directly.
// The proxy forwards everything, but can:
//   - cut only the live /stream responses and reject new ones (audio loss while
//     the API and SSE stay up),
//   - cut only SSE responses (state-delivery loss while audio stays up),
//   - block every request and destroy existing sockets (network loss).
//
// This is deliberately a TCP/HTTP-level cut, not a Playwright route mock:
// Chromium media requests do not reliably surface through page.route, and a
// real socket close is what the server's write path observes.

const http = require('node:http');

function createFaultProxy({ targetHost = '127.0.0.1', targetPort, listenPort = 0 } = {}) {
  let mode = 'pass'; // pass | cut-stream | cut-sse | block
  const clientSockets = new Set();
  const streamSockets = new Set();
  const sseSockets = new Set();
  const streamUpstreams = new Set();

  function track(set, socket) {
    if (!socket) return;
    set.add(socket);
    socket.once('close', () => set.delete(socket));
  }

  const server = http.createServer((req, res) => {
    const isStream = (req.url || '').startsWith('/stream');
    const isSSE = (req.url || '').startsWith('/api/events');

    if (mode === 'block' || (mode === 'cut-stream' && isStream) || (mode === 'cut-sse' && isSSE)) {
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '1' });
      res.end('fault injected');
      return;
    }

    // Preserve the browser's Host so Origin/Host checks see the public
    // (proxy) origin, exactly as a TLS terminator or Tailscale Serve would.
    const headers = { ...req.headers };
    const upstream = http.request(
      { host: targetHost, port: targetPort, path: req.url, method: req.method, headers },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        if (isStream) {
          track(streamSockets, res.socket);
          track(streamSockets, up.socket);
          // Pausing the upstream reader simulates a TCP stall without closing
          // the connection: the browser sees a frozen media timeline while the
          // server still believes the stream is open.
          streamUpstreams.add(up);
          up.on('close', () => streamUpstreams.delete(up));
        }
        if (isSSE) track(sseSockets, res.socket), track(sseSockets, up.socket);
        up.pipe(res);
        up.on('error', () => res.destroy());
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('upstream error');
    });
    req.pipe(upstream);
    res.on('close', () => upstream.destroy());
  });

  server.on('connection', (socket) => track(clientSockets, socket));

  function destroy(set) {
    for (const socket of set) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    set.clear();
  }

  return {
    async listen() {
      await new Promise((resolve) => server.listen(listenPort, '127.0.0.1', resolve));
      return server.address().port;
    },
    get port() {
      return server.address() ? server.address().port : listenPort;
    },
    get url() {
      return `http://127.0.0.1:${this.port}`;
    },
    cutStream() {
      mode = 'cut-stream';
      destroy(streamSockets);
    },
    restoreStream() {
      mode = 'pass';
    },
    // Freeze only the data of stream responses that are already open. New
    // stream requests are allowed, so the client can recover on a fresh
    // connection while the old, stalled response remains open.
    stallStream() {
      for (const upstream of streamUpstreams) {
        try {
          upstream.pause();
        } catch {
          // Already gone.
        }
      }
    },
    resumeStream() {
      for (const upstream of streamUpstreams) {
        try {
          upstream.resume();
        } catch {
          // Already gone.
        }
      }
    },
    cutSSE() {
      mode = 'cut-sse';
      destroy(sseSockets);
    },
    restoreSSE() {
      mode = 'pass';
    },
    blockAll() {
      mode = 'block';
      destroy(streamSockets);
      destroy(sseSockets);
      destroy(clientSockets);
    },
    unblock() {
      mode = 'pass';
    },
    async close() {
      destroy(streamSockets);
      destroy(sseSockets);
      destroy(clientSockets);
      for (const upstream of streamUpstreams) {
        try {
          upstream.destroy();
        } catch {
          // Already gone.
        }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = { createFaultProxy };

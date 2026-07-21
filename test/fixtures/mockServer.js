import http from 'node:http';
import fs from 'node:fs';

// A minimal stand-in for a real target service: accepts any POST, writes a log line reflecting the
// request body, responds 200. Used only by the tool's own tests (test/lib/runEngine.test.js) so
// autotest's end-to-end path can be exercised without a real service.
function createMockServer({ logFile }) {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        body = {};
      }

      const status = body.status ?? 'unknown';
      let line = `[${new Date().toISOString()}] scenario status=${status} handled\n`;
      if (status.includes('mismatch')) {
        line += `[${new Date().toISOString()}] validation failed: quantity requested=5 actual=3\n`;
      }
      fs.appendFileSync(logFile, line);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status }));
    });
  });
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4545);
  const logFile = process.env.LOG_FILE ?? '/tmp/autotest-example-mock.log';
  fs.writeFileSync(logFile, ''); // start each manual run with a clean log
  const server = createMockServer({ logFile });
  server.listen(port, () => {
    console.log(`mock server listening on :${port}, logging to ${logFile}`);
  });
}

export { createMockServer };

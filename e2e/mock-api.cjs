// Loopback stand-in for the Wavi web API so the real app can be driven signed in
// without any account or network. Every action answers with an empty, well-formed body.
const http = require('http');
const seen = [];
http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const action = req.headers['x-desktop-action'] || req.headers['x-remote-action'] || '';
    seen.push(`${req.method} ${req.url} ${action}`);
    if (process.env.MOCK_API_LOG) require('fs').writeFileSync(process.env.MOCK_API_LOG, seen.join('\n'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ accountId: 'acct-e2e', links: [], projects: [], versions: [], commands: [], sessions: [], takes: [], items: [] }));
  });
}).listen(Number(process.env.MOCK_API_PORT || 18080), '127.0.0.1');

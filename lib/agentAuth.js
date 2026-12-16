// Read-only toegang voor AI-agents (MLC Team-plugin) via een vaste API-sleutel.
// - Sleutel in env-var AGENT_API_KEY (min. 32 tekens); zonder sleutel staat de API uit.
// - Verzoek: Authorization: Bearer <AGENT_API_KEY>
// - Alleen GET; de agent-API kan niets wijzigen.
const crypto = require('crypto');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function requireAgent(req, res) {
  const key = process.env.AGENT_API_KEY || '';
  if (key.length < 32) {
    send(res, 503, { error: 'Agent-API is uitgeschakeld (AGENT_API_KEY ontbreekt of is korter dan 32 tekens).' });
    return false;
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    send(res, 405, { error: 'De agent-API is alleen-lezen (alleen GET).' });
    return false;
  }
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m || !safeEqual(m[1].trim(), key)) {
    send(res, 401, { error: 'Ongeldige of ontbrekende API-sleutel.' });
    return false;
  }
  return true;
}

module.exports = { requireAgent, send };

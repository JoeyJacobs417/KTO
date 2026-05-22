// Audit log — registreert admin- en systeem-acties.
const storage = require('./storage');
const { id } = require('./ids');
const { parseCookies, verifyToken, COOKIE_NAME } = require('./auth');

const MAX_ENTRIES = 5000; // bovengrens om groei te beperken

// In-memory cache: blijft bestaan zolang de serverless container warm is.
// Voorkomt dat elke audit-pagina-load een verse Redis GET van het hele
// audit-array doet.
let cache = { data: null, timestamp: 0 };
const CACHE_TTL_MS = 30_000;

function invalidateCache() { cache = { data: null, timestamp: 0 }; }

async function readAllLogs() {
  if (cache.data && (Date.now() - cache.timestamp) < CACHE_TTL_MS) return cache.data;
  const logs = await storage.read('audit', []);
  cache = { data: Array.isArray(logs) ? logs : [], timestamp: Date.now() };
  return cache.data;
}

async function log(entry) {
  const logs = await storage.read('audit', []);
  const record = {
    id: id('log'),
    timestamp: new Date().toISOString(),
    actor: entry.actor || 'system',
    action: entry.action,
    targetType: entry.targetType || null,
    targetId: entry.targetId || null,
    targetLabel: entry.targetLabel || null,
    details: entry.details || null,
    ip: entry.ip || null,
  };
  logs.push(record);
  const trimmed = logs.length > MAX_ENTRIES ? logs.slice(-MAX_ENTRIES) : logs;
  await storage.write('audit', trimmed);
  invalidateCache();
  return record;
}

async function list() {
  return await readAllLogs();
}

async function query({ page = 1, pageSize = 50, actor = '', action = '', from = '', to = '', includeFacets = false } = {}) {
  const all = await readAllLogs();
  // Sorteer aflopend op timestamp (nieuwste eerst)
  const sorted = [...all].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));

  const fromT = from ? new Date(from).getTime() : null;
  const toT = to ? new Date(to).getTime() : null;

  const filtered = sorted.filter(l => {
    if (actor && l.actor !== actor) return false;
    if (action && l.action !== action) return false;
    if (fromT || toT) {
      const t = new Date(l.timestamp).getTime();
      if (fromT && t < fromT) return false;
      if (toT && t > toT) return false;
    }
    return true;
  });

  const total = filtered.length;
  const ps = Math.max(1, Math.min(500, Number(pageSize) || 50));
  const pageCount = Math.max(1, Math.ceil(total / ps));
  const p = Math.max(1, Math.min(pageCount, Number(page) || 1));
  const start = (p - 1) * ps;
  const items = filtered.slice(start, start + ps);

  const result = { items, total, page: p, pageSize: ps, pageCount };
  if (includeFacets) {
    // Facets uit het ongelimiteerde set (zodat dropdowns niet leeg lopen na filter)
    const actors = Array.from(new Set(sorted.map(l => l.actor || 'unknown'))).sort();
    const actions = Array.from(new Set(sorted.map(l => l.action))).sort();
    result.actors = actors;
    result.actions = actions;
  }
  return result;
}

function getActor(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[COOKIE_NAME];
  if (!token) return 'public';
  const decoded = verifyToken(token);
  return decoded ? decoded.username : 'public';
}

function getIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || null;
}

module.exports = { log, list, query, getActor, getIp };

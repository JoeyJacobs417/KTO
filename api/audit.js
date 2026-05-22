const { isAuthenticated } = require('../lib/auth');
const audit = require('../lib/audit');

function csvEscape(v) {
  if (v == null) return '';
  const s = String(v).replace(/"/g, '""');
  return `"${s}"`;
}

function buildCsv(logs) {
  const headers = ['Tijdstip', 'Gebruiker', 'Actie', 'Type', 'Target', 'Details', 'IP'];
  const rows = logs.map(l => [
    new Date(l.timestamp).toLocaleString('nl-NL'),
    l.actor || '',
    l.action || '',
    l.targetType || '',
    l.targetLabel || l.targetId || '',
    l.details ? JSON.stringify(l.details) : '',
    l.ip || '',
  ].map(csvEscape).join(';'));
  return '﻿' + headers.map(csvEscape).join(';') + '\n' + rows.join('\n');
}

module.exports = async (req, res) => {
  if (!isAuthenticated(req)) {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'Niet ingelogd' }));
  }

  const url = new URL(req.url, 'http://localhost');
  const format = url.searchParams.get('format');

  if (format === 'csv') {
    // Volledige export blijft alle logs leveren (gefilterd op de meegegeven filters).
    const logs = await audit.list();
    const sorted = [...logs].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    const csv = buildCsv(sorted);
    const filename = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.end(csv);
  }

  // Server-side gepagineerde + gefilterde view
  const page = Number(url.searchParams.get('page') || '1');
  const pageSize = Number(url.searchParams.get('pageSize') || '50');
  const actor = url.searchParams.get('actor') || '';
  const action = url.searchParams.get('action') || '';
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  const includeFacets = url.searchParams.get('facets') === '1';

  const result = await audit.query({ page, pageSize, actor, action, from, to, includeFacets });

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(result));
};

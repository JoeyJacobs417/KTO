// Read-only agent-API voor de MLC Team-plugin (Claude). Alleen GET, met
// Authorization: Bearer <AGENT_API_KEY>. Zie lib/agentAuth.js en README.
//
// Bereikbaar op /api/agent (vercel.json-rewrite naar api/responses.js, dat bij een
// Bearer-header hierheen doorverwijst). Zo komt er geen extra serverless functie bij
// (Vercel Hobby staat maximaal 12 functies toe).
//
// GET /api/agent?resource=summary&type=klant|medewerker&since=YYYY-MM-DD
//     -> aantal reacties, gemiddeld cijfer, NPS (klant), trend per maand
// GET /api/agent?resource=responses&type=klant|medewerker&since=YYYY-MM-DD&max_score=6&company=<naam>&limit=50
//     -> reacties met cijfer, open antwoorden, contact en ronde (nieuwste eerst)
// GET /api/agent?resource=rounds&type=klant|medewerker
//     -> rondes met verstuurd / ingevuld / respons-%
// GET /api/agent?resource=contacts&type=klant|medewerker
//     -> contacten met laatste uitnodiging en reactie, laatste cijfer
// GET /api/agent?resource=contact&email=<adres>   (of &id=<id>)
//     -> één contact met de cijfers en antwoorden over de tijd
const storage = require('./storage');
const contactsLib = require('./contacts');
const roundsLib = require('./rounds');
const { requireAgent, send } = require('./agentAuth');

const LABELS = {
  klant: { q1_overall: 'cijfer_dienstverlening', q_low_reason: 'reden_lage_score', q6_likes: 'waardeert', q7_improve: 'kan_beter', q4_ai_opportunities: 'ai_kansen' },
  medewerker: { q1_overall: 'cijfer_werkbeleving', q_low_reason: 'reden_lage_score', q6_likes: 'geeft_energie', q7_improve: 'mag_anders', q4_extra: 'ontwikkeling_en_groei' },
};

const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const typeOf = (x) => (x && x.type === 'medewerker' ? 'medewerker' : 'klant');

function stats(entries, type) {
  const counted = entries.filter((e) => !e.excluded && Number.isFinite(Number((e.answers || {}).q1_overall)));
  const n = counted.length;
  if (!n) return { count: 0, average: null, nps: null };
  let sum = 0, pro = 0, det = 0;
  for (const e of counted) {
    const s = Number(e.answers.q1_overall);
    sum += s;
    if (s >= 9) pro++; else if (s <= 6) det++;
  }
  const out = { count: n, average: Math.round((sum / n) * 100) / 100, low_scores: counted.filter((e) => Number(e.answers.q1_overall) <= 6).length };
  if (type === 'klant') out.nps = Math.round(((pro - det) / n) * 100);
  return out;
}

function shapeResponse(e, contactsById) {
  const type = typeOf(e);
  const a = e.answers || {};
  const c = contactsById[e.contactId] || {};
  const answers = {};
  for (const [k, label] of Object.entries(LABELS[type])) {
    if (a[k] !== undefined && a[k] !== null && a[k] !== '') answers[label] = a[k];
  }
  if (type === 'klant' && a.q_marketing_consent !== undefined) answers.open_voor_marketing = !!a.q_marketing_consent;
  return {
    id: e.id,
    type,
    date: e.createdAt,
    name: c.name || a.name || null,
    [type === 'medewerker' ? 'afdeling' : 'company']: c.company || a.company || null,
    email: c.email || a.email || null,
    account_manager: type === 'klant' ? (c.accountManager || null) : undefined,
    round_id: e.roundId || null,
    excluded: !!e.excluded,
    answers,
  };
}

async function load() {
  const [responses, contacts] = await Promise.all([storage.readAll(), contactsLib.list()]);
  const contactsById = Object.fromEntries(contacts.map((c) => [c.id, c]));
  return { responses, contacts, contactsById };
}

function filterByType(list, q) {
  if (!q.type) return list;
  const t = q.type === 'medewerker' ? 'medewerker' : 'klant';
  return list.filter((x) => typeOf(x) === t);
}

async function summary(q) {
  const { responses } = await load();
  const out = { generated_at: new Date().toISOString() };
  for (const type of q.type ? [q.type === 'medewerker' ? 'medewerker' : 'klant'] : ['klant', 'medewerker']) {
    let list = responses.filter((e) => typeOf(e) === type);
    if (isIsoDate(q.since)) list = list.filter((e) => String(e.createdAt).slice(0, 10) >= q.since);
    const byMonth = new Map();
    for (const e of list) {
      const m = String(e.createdAt).slice(0, 7);
      if (!byMonth.has(m)) byMonth.set(m, []);
      byMonth.get(m).push(e);
    }
    out[type] = {
      ...stats(list, type),
      last_response_at: list.reduce((acc, e) => (e.createdAt > acc ? e.createdAt : acc), '') || null,
      per_month: [...byMonth.keys()].sort().map((m) => ({ month: m, ...stats(byMonth.get(m), type) })),
    };
  }
  return out;
}

async function responsesRes(q) {
  const { responses, contactsById } = await load();
  let list = filterByType(responses, q);
  if (isIsoDate(q.since)) list = list.filter((e) => String(e.createdAt).slice(0, 10) >= q.since);
  if (q.max_score) list = list.filter((e) => Number((e.answers || {}).q1_overall) <= Number(q.max_score));
  if (q.round_id) list = list.filter((e) => e.roundId === q.round_id);
  let shaped = list.map((e) => shapeResponse(e, contactsById));
  if (q.company) {
    const c = String(q.company).toLowerCase();
    shaped = shaped.filter((r) => String(r.company || r.afdeling || '').toLowerCase().includes(c));
  }
  shaped.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
  return { total: shaped.length, returned: Math.min(limit, shaped.length), responses: shaped.slice(0, limit) };
}

async function roundsRes(q) {
  const [rounds, invitations, { responses }] = await Promise.all([roundsLib.listRounds(), roundsLib.listInvitations(), load()]);
  const list = filterByType(rounds, q)
    .map((r) => {
      const inv = invitations.filter((i) => i.roundId === r.id);
      const sent = inv.filter((i) => i.sentAt).length;
      const responded = inv.filter((i) => i.respondedAt).length;
      const resp = responses.filter((e) => e.roundId === r.id);
      return {
        id: r.id, type: typeOf(r), created_at: r.createdAt, triggered_by: r.triggeredBy || null,
        invited: inv.length, sent, responded,
        response_rate_pct: sent ? Math.round((responded / sent) * 100) : null,
        ...stats(resp, typeOf(r)),
      };
    })
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { count: list.length, rounds: list };
}

function lastResponseFor(contactId, responses) {
  return responses
    .filter((e) => e.contactId === contactId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
}

async function contactsRes(q) {
  const { contacts, responses } = await load();
  const list = filterByType(contacts, q).map((c) => {
    const last = lastResponseFor(c.id, responses);
    return {
      id: c.id, type: typeOf(c), name: c.name, [typeOf(c) === 'medewerker' ? 'afdeling' : 'company']: c.company || null,
      email: c.email, account_manager: typeOf(c) === 'klant' ? (c.accountManager || null) : undefined,
      active: c.active !== false && !c.optOut && !c.bounced,
      opt_out: !!c.optOut, bounced: !!c.bounced,
      last_invited_at: c.lastInvitedAt || null,
      last_responded_at: c.lastRespondedAt || (last ? last.createdAt : null),
      last_score: last ? Number((last.answers || {}).q1_overall) || null : null,
    };
  });
  return { count: list.length, contacts: list };
}

async function contactRes(q) {
  const { contacts, responses, contactsById } = await load();
  let c = null;
  if (q.id) c = contacts.find((x) => x.id === q.id) || null;
  if (!c && q.email) c = contacts.find((x) => String(x.email || '').toLowerCase() === String(q.email).toLowerCase()) || null;
  if (!c) return { status: 404, body: { error: 'Contact niet gevonden (geef id of email).' } };
  const own = responses.filter((e) => e.contactId === c.id || (!e.contactId && String((e.answers || {}).email || '').toLowerCase() === String(c.email).toLowerCase()));
  const shaped = own.map((e) => shapeResponse(e, contactsById)).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    status: 200,
    body: {
      id: c.id, type: typeOf(c), name: c.name, company: c.company || null, email: c.email,
      account_manager: typeOf(c) === 'klant' ? (c.accountManager || null) : undefined,
      last_invited_at: c.lastInvitedAt || null,
      ...stats(own, typeOf(c)),
      responses: shaped,
    },
  };
}

module.exports = async (req, res) => {
  if (!requireAgent(req, res)) return;
  const url = new URL(req.url, 'http://localhost');
  const q = Object.fromEntries(url.searchParams.entries());
  const handlers = { summary, responses: responsesRes, rounds: roundsRes, contacts: contactsRes, contact: contactRes };
  const fn = handlers[q.resource];
  if (!fn) return send(res, 404, { error: `Onbekende resource. Kies uit: ${Object.keys(handlers).join(', ')}` });
  try {
    const out = await fn(q);
    if (out && out.status && out.body) return send(res, out.status, out.body);
    return send(res, 200, out);
  } catch (e) {
    console.error('[agent-api]', e);
    return send(res, 500, { error: 'Interne fout' });
  }
};

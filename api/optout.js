const rounds = require('../lib/rounds');
const contacts = require('../lib/contacts');
const audit = require('../lib/audit');

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 50_000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function langOf(contact) {
  if (!contact) return 'nl';
  if ((contact.type || 'klant') !== 'klant') return 'nl';
  return contact.language === 'en' ? 'en' : 'nl';
}

function shellHtml(title, bodyHtml) {
  const safeTitle = esc(title);
  return `<!doctype html>
<html lang="nl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <main class="container" style="text-align:center;">
    <div class="brand" style="justify-content:center;">
      <div class="logo" aria-hidden="true"></div>
      <div class="name">Klanttevredenheidsonderzoek</div>
    </div>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderMessage(title, message) {
  return shellHtml(title, `<h1>${esc(title)}</h1><p class="lead">${esc(message)}</p>`);
}

function renderConfirm(token, lang) {
  const t = esc(token);
  if (lang === 'en') {
    return shellHtml('Confirm unsubscribe', `
      <h1>Are you sure you want to unsubscribe?</h1>
      <p class="lead">If you confirm, you will no longer receive survey emails from us.</p>
      <form method="POST" action="/api/optout" style="margin-top:24px;">
        <input type="hidden" name="t" value="${t}" />
        <button type="submit" class="btn" style="padding:12px 20px;">Yes, unsubscribe me</button>
      </form>
      <p class="meta" style="margin-top:16px;">You can close this page if you didn't mean to click the link.</p>
    `);
  }
  return shellHtml('Uitschrijven bevestigen', `
    <h1>Weet je zeker dat je je wilt uitschrijven?</h1>
    <p class="lead">Als je bevestigt, ontvang je geen survey-mails meer van ons.</p>
    <form method="POST" action="/api/optout" style="margin-top:24px;">
      <input type="hidden" name="t" value="${t}" />
      <button type="submit" class="btn" style="padding:12px 20px;">Ja, schrijf me uit</button>
    </form>
    <p class="meta" style="margin-top:16px;">Per ongeluk op de link geklikt? Sluit deze pagina dan gewoon.</p>
  `);
}

function renderDone(lang) {
  if (lang === 'en') {
    return renderMessage(
      "You're unsubscribed",
      "You will no longer receive customer survey emails from us. If you change your mind, just send us an email."
    );
  }
  return renderMessage(
    'Je bent uitgeschreven',
    'Je ontvangt geen klanttevredenheidsmails meer van ons. Mocht je hier op terug willen komen, stuur ons gewoon een mailtje.'
  );
}

function renderAlready(lang) {
  if (lang === 'en') {
    return renderMessage("You're already unsubscribed", "We no longer send you survey emails. No further action needed.");
  }
  return renderMessage('Je staat al uitgeschreven', 'We sturen je geen survey-mails meer. Je hoeft verder niks te doen.');
}

function renderInvalid() {
  return renderMessage('Ongeldige link', 'Deze opt-out link is ongeldig of bestaat niet.');
}

async function resolveToken(req) {
  // Token kan in query (GET) of body (POST form / json) staan
  const url = new URL(req.url, 'http://localhost');
  let token = url.searchParams.get('t');
  if (!token && req.method === 'POST') {
    const raw = await readBody(req);
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/json')) {
      try { token = JSON.parse(raw).t || null; } catch {}
    } else {
      token = new URLSearchParams(raw).get('t');
    }
  }
  return token;
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  const token = await resolveToken(req);
  if (!token) { res.statusCode = 400; return res.end(renderInvalid()); }

  const inv = await rounds.getInvitationByToken(token);
  if (!inv) { res.statusCode = 404; return res.end(renderInvalid()); }

  const contact = await contacts.getById(inv.contactId);
  const lang = langOf(contact);

  // GET → bevestigingspagina (geen wijziging, zodat scanners niets per ongeluk uitschrijven)
  if (req.method !== 'POST') {
    if (contact && contact.optOut) {
      res.statusCode = 200;
      return res.end(renderAlready(lang));
    }
    res.statusCode = 200;
    return res.end(renderConfirm(token, lang));
  }

  // POST → daadwerkelijk uitschrijven
  if (contact && contact.optOut) {
    res.statusCode = 200;
    return res.end(renderAlready(lang));
  }

  try {
    await contacts.update(inv.contactId, { optOut: true, active: false });
    try {
      await audit.log({
        actor: 'public',
        ip: audit.getIp(req),
        action: 'contact.optout',
        targetType: 'contact',
        targetId: inv.contactId,
        targetLabel: contact ? ([contact.name, contact.company].filter(Boolean).join(' — ') || contact.email) : inv.contactId,
        details: { userAgent: req.headers['user-agent'] || null },
      });
    } catch (e) { console.error('Audit error:', e); }
  } catch (e) {
    console.error('Opt-out update error:', e);
    res.statusCode = 500;
    return res.end(renderMessage('Er ging iets mis', 'We konden je voorkeur niet opslaan. Stuur ons een mailtje en we regelen het handmatig.'));
  }

  res.statusCode = 200;
  res.end(renderDone(lang));
};

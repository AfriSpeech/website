export function renderAdminPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AfriSpeech Admin</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Inter, system-ui, sans-serif; background:#fafafa; color:#101813; margin:0; }
    header, main { max-width: 1100px; margin: auto; padding: 24px; }
    h1 { color:#1B4332; margin: 0 0 4px; }
    h2 { margin: 0; font-size: 18px; }
    .card { background:#fff; border:1px solid #E4E4E7; border-radius:10px; padding:18px; margin-bottom:14px; }
    .row { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
    .muted { color:#525D56; font-size:14px; }
    button { border:0; border-radius:999px; padding:8px 14px; font-weight:600; cursor:pointer; font:inherit; }
    button:disabled { opacity:.6; cursor:not-allowed; }
    .primary { background:#1B4332; color:white; }
    .secondary { background:#eee; color:#333; }
    .danger { background:#fee2e2; color:#991b1b; }
    .status { display:inline-block; font-size:12px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; padding:2px 8px; border-radius:999px; background:#eef2f0; color:#2D6A4F; }
    .status.pending { background:#fff4d6; color:#8a5a00; }
    .status.rejected { background:#fee2e2; color:#991b1b; }
    .error { color:#a3271d; font-size:14px; margin-top:8px; }
    .item { border-top:1px solid #E4E4E7; padding:14px 0; }
    .item:first-child { border-top:0; padding-top:0; }
    .item:last-child { padding-bottom:0; }
    .item p { margin:6px 0; }
    .actions { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; align-items:center; }
    ul { margin:10px 0 0; padding-left:20px; line-height:1.6; }
    code { background:#f4f6f5; border:1px solid #D4DAD6; border-radius:6px; padding:2px 6px; font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:13px; }
  </style>
</head>
<body>
<header>
  <div class="row">
    <div>
      <h1>Africa-TTS Admin</h1>
      <p class="muted">Review and approve commercial licence requests here. Approved licences are emailed to the applicant. Managed API hosting requests arrive by email only.</p>
    </div>
    <button id="logout" class="secondary" type="button" hidden>Log out</button>
  </div>
</header>
<main id="app"><p class="muted">Loading&hellip;</p></main>
<script>
  const app = document.getElementById('app');
  const logoutButton = document.getElementById('logout');
  let applications = [];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmt(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function statusClass(status) {
    return 'status ' + (status === 'approved' ? '' : status);
  }

  async function requestLoginLink() {
    const button = document.getElementById('request-login-link');
    const message = document.getElementById('login-message');
    const error = document.getElementById('login-error');
    button.disabled = true;
    message.textContent = 'Sending link...';
    error.textContent = '';
    try {
      const res = await fetch('/api/admin/trial-licenses/login/request', { method: 'POST' });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || 'Could not send login link.');
      message.textContent = 'Check your inbox, then click the login link.';
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  }

  function renderLogin() {
    logoutButton.hidden = true;
    app.replaceChildren();
    const section = el('section', 'card');
    section.append(el('h2', '', 'Admin login'));
    section.append(el('p', 'muted', 'Use the one-time login link sent to the admin email.'));
    const row = el('div', 'row');
    row.style.margin = '14px 0';
    const button = el('button', 'primary', 'Send login link');
    button.id = 'request-login-link';
    button.type = 'button';
    const message = el('span', 'muted', '');
    message.id = 'login-message';
    row.append(button, message);
    section.append(row);
    const error = el('div', 'error', '');
    error.id = 'login-error';
    section.append(error);
    app.append(section);
    if (new URLSearchParams(window.location.search).get('login') === 'failed') {
      error.textContent = 'That login link is invalid or expired. Request a new one.';
    }
    button.addEventListener('click', requestLoginLink);
  }

  function commercialLicenceCard() {
    const section = el('section', 'card');
    section.append(el('h2', '', 'Commercial licence requests — admin approval'));
    section.append(el('p', 'muted', 'Commercial licence requests wait for review here. Once approved, the applicant receives an unlimited commercial licence under CC-BY-4.0 for all Africa-TTS models, including Africa TTS Turbo.'));
    const steps = el('ol');
    steps.style.margin = '10px 0 0';
    steps.style.paddingLeft = '20px';
    steps.style.lineHeight = '1.7';
    [
      'The applicant submits the form on /access with their intended purpose and languages.',
      'The request appears below as pending; approving it generates a licence reference and emails the confirmation.',
      'The models are public on Hugging Face (AfriSpeech/africa-tts and AfriSpeech/africa-tts-40m for Africa TTS Turbo).',
      'Managed API hosting requests are sent directly to the admin email for a reply and do not appear in this queue.',
    ].forEach(function (text) { steps.append(el('li', '', text)); });
    section.append(steps);
    return section;
  }

  const PLAN_LABELS = {
    commercial: 'Unlimited commercial licence (CC-BY-4.0)',
    hosting: 'Managed API hosting',
    trial: 'Free one-year trial (legacy)',
    'commercial-40m': 'Commercial 40M model access (legacy)',
  };

  function renderApplications() {
    const section = el('section', 'card');
    const header = el('div', 'row');
    header.append(el('h2', '', 'Licence records'));
    const pending = applications.filter(function (a) { return a.status === 'pending'; }).length;
    header.append(el('span', 'muted', pending + ' pending · ' + applications.length + ' total'));
    section.append(el('p', 'muted', 'Pending commercial licence requests and legacy trials await review. Approved licences are recorded here.'));

    const list = el('div');
    if (!applications.length) list.append(el('p', 'muted', 'No access requests yet.'));

    applications.forEach(function (a) {
      const plan = a.plan || 'commercial';
      const item = el('article', 'item');
      const top = el('div', 'row');
      const title = el('strong', '', a.organization);
      const badge = el('span', statusClass(a.status), a.status);
      top.append(title, badge);
      item.append(top);
      item.append(el('p', '', PLAN_LABELS[plan] || plan));
      item.append(el('p', 'muted', [a.requesterName, a.position, a.country, a.email].filter(Boolean).join(' · ')));
      if (a.useCase) item.append(el('p', '', 'Purpose: ' + a.useCase));
      if ((a.languageNames || []).length) item.append(el('p', 'muted', 'Languages: ' + a.languageNames.join(', ')));
      const submitted = 'Submitted ' + fmt(a.submittedAt);
      item.append(el('p', 'muted', plan === 'trial' && a.requestedFrom ? submitted + ' · Requested ' + fmt(a.requestedFrom) + ' to ' + fmt(a.requestedTo) : submitted));
      if (a.status === 'approved') {
        const issued = plan === 'trial'
          ? 'Approved trial: ' + fmt(a.licenseFrom) + ' to ' + fmt(a.licenseTo)
          : 'Licence ' + (a.licenseRef || '') + ' issued ' + fmt(a.approvedAt || a.submittedAt);
        const email = a.approvalEmailSent ? ' · licence email sent' : ' · licence email not sent';
        item.append(el('p', '', issued + email));
      }
      if (a.status === 'pending' && (plan === 'commercial' || plan === 'trial')) {
        const actions = el('div', 'actions');
        const approve = el('button', 'primary', plan === 'commercial' ? 'Approve & email licence' : 'Approve & email');
        approve.type = 'button';
        const reject = el('button', 'danger', 'Reject');
        reject.type = 'button';
        const note = el('span', 'muted', '');
        approve.addEventListener('click', async function () {
          approve.disabled = true;
          reject.disabled = true;
          note.textContent = 'Approving...';
          try {
            const res = await fetch('/api/admin/trial-licenses/' + encodeURIComponent(a.id) + '/approve', { method: 'POST', credentials: 'include' });
            const data = await res.json().catch(function () { return {}; });
            if (!res.ok) throw new Error(data.error || 'Could not approve application.');
            await loadData();
            if (data.emailSent === false) {
              window.alert('Request approved, but the approval email could not be sent. Check Brevo settings.');
            }
          } catch (err) {
            note.textContent = err.message;
            approve.disabled = false;
            reject.disabled = false;
          }
        });
        reject.addEventListener('click', async function () {
          if (!window.confirm('Reject the trial application from ' + a.organization + '?')) return;
          approve.disabled = true;
          reject.disabled = true;
          note.textContent = 'Rejecting...';
          try {
            const res = await fetch('/api/admin/trial-licenses/' + encodeURIComponent(a.id) + '/reject', { method: 'POST', credentials: 'include' });
            const data = await res.json().catch(function () { return {}; });
            if (!res.ok) throw new Error(data.error || 'Could not reject application.');
            await loadData();
          } catch (err) {
            note.textContent = err.message;
            approve.disabled = false;
            reject.disabled = false;
          }
        });
        actions.append(approve, reject, note);
        item.append(actions);
      }
      list.append(item);
    });
    section.append(list);
    return section;
  }

  function renderDashboard() {
    logoutButton.hidden = false;
    app.replaceChildren(commercialLicenceCard(), renderApplications());
  }

  async function loadData() {
    const res = await fetch('/api/admin/trial-licenses', { credentials: 'include' });
    if (res.status === 401) { renderLogin(); return; }
    if (!res.ok) {
      app.replaceChildren(el('p', 'error', 'Could not load licence records.'));
      return;
    }
    const data = await res.json().catch(function () { return {}; });
    applications = data.applications || [];
    renderDashboard();
  }

  logoutButton.addEventListener('click', async function () {
    await fetch('/api/admin/trial-licenses/logout', { method: 'POST', credentials: 'include' }).catch(function () {});
    renderLogin();
  });

  loadData();
</script>
</body>
</html>`;
}

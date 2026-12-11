import type { FastifyInstance } from 'fastify';

const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Hermes — Webhook Delivery Console</title>
  <style>
    :root {
      --bg: #0b0e14;
      --panel: #131822;
      --panel-2: #19202d;
      --border: #252f42;
      --text: #e6edf3;
      --muted: #8b98ad;
      --accent: #58a6ff;
      --green: #3fb950;
      --amber: #d29922;
      --red: #f85149;
      --purple: #a371f7;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    code, pre, .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .logo {
      background: linear-gradient(135deg, #58a6ff, #a371f7);
      color: #0b0e14;
      font-weight: 800;
      padding: 4px 10px;
      border-radius: 6px;
      letter-spacing: 0.06em;
      font-size: 13px;
    }
    .stats {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
    }
    .pill {
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--muted);
    }
    .pill strong { color: var(--text); }
    .pill.delivered strong { color: var(--green); }
    .pill.retrying strong { color: var(--amber); }
    .pill.dead_letter strong { color: var(--red); }
    .pill.pending strong { color: var(--accent); }
    main {
      max-width: 1320px;
      margin: 0 auto;
      padding: 20px 24px 48px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .card.full { grid-column: 1 / -1; }
    h2 {
      margin: 0 0 12px;
      font-size: 14px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    label {
      display: block;
      font-size: 12px;
      color: var(--muted);
      margin: 10px 0 4px;
    }
    input, select, textarea {
      width: 100%;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 13px;
      font-family: inherit;
    }
    textarea { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; min-height: 76px; resize: vertical; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .btns { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
    button {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); }
    button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; }
    button.primary:hover { background: #388bfd; }
    button.warn { border-color: var(--amber); color: var(--amber); }
    button.danger { border-color: var(--red); color: var(--red); }
    button.active { background: #1f6feb; border-color: #58a6ff; color: #fff; }
    .toast {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      font-size: 12px;
      min-height: 34px;
      word-break: break-all;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th { color: var(--muted); font-weight: 600; }
    tr.clickable { cursor: pointer; }
    tr.clickable:hover { background: var(--panel-2); }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .b-delivered { background: rgba(63,185,80,0.16); color: var(--green); }
    .b-retrying, .b-processing { background: rgba(210,153,34,0.16); color: var(--amber); }
    .b-dead_letter { background: rgba(248,81,73,0.16); color: var(--red); }
    .b-pending { background: rgba(88,166,255,0.16); color: var(--accent); }
    .inbox {
      max-height: 310px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-top: 10px;
    }
    .hit {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 12px;
    }
    .hit-top { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
    .muted { color: var(--muted); }
    .drawer {
      margin-top: 12px;
      padding: 12px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      display: none;
    }
    .drawer.open { display: block; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="logo">HERMES</span>
      <div>
        <div style="font-weight:700;font-size:15px;">High-Concurrency Webhook Delivery Engine</div>
        <div class="muted" style="font-size:12px;">PostgreSQL SKIP LOCKED · Redis Lua Rate Limiter · HMAC-SHA256 · DLQ Replay</div>
      </div>
    </div>
    <div class="stats">
      <span class="pill" id="healthPill">Checking health...</span>
      <span class="pill pending">Pending: <strong id="cntPending">0</strong></span>
      <span class="pill retrying">Retrying: <strong id="cntRetrying">0</strong></span>
      <span class="pill delivered">Delivered: <strong id="cntDelivered">0</strong></span>
      <span class="pill dead_letter">Dead Letter: <strong id="cntDead">0</strong></span>
    </div>
  </header>

  <main>
    <section class="card">
      <h2>
        <span>1. Producer &amp; Endpoints</span>
        <button id="btnDemoEndpoint" class="primary">+ 1-Click Demo Endpoint</button>
      </h2>

      <div class="row">
        <div>
          <label>Target Endpoint</label>
          <select id="endpointSelect"></select>
        </div>
        <div>
          <label>Event Type</label>
          <input id="eventType" value="order.paid" />
        </div>
      </div>

      <div class="row">
        <div>
          <label>Idempotency Key</label>
          <input id="idemKey" />
        </div>
        <div>
          <label>Custom Endpoint URL (optional)</label>
          <div style="display:flex;gap:6px;">
            <input id="customUrl" placeholder="http://..." />
            <button id="btnCreateCustom">Add</button>
          </div>
        </div>
      </div>

      <label>JSON Payload</label>
      <textarea id="payloadInput">{ "order_id": 123, "amount_cents": 5000, "currency": "USD" }</textarea>

      <div class="btns">
        <button id="btnSendEvent" class="primary">Send Event (POST /events)</button>
        <button id="btnSendDup">Send Same Key Again (Test Idempotency)</button>
        <button id="btnSendBurst" class="warn">Send Burst (15 Events)</button>
        <button id="btnNewKey">New Key</button>
      </div>

      <div class="toast mono" id="producerToast">Create an endpoint or click "+ 1-Click Demo Endpoint" to begin.</div>
    </section>

    <section class="card">
      <h2>
        <span>2. Simulated Customer Receiver (<code id="receiverUrlLabel">/_demo/receiver</code>)</span>
        <button id="btnClearInbox">Clear</button>
      </h2>
      <div class="muted" style="font-size:12px;">Switch how the customer server responds when Hermes delivers a webhook:</div>
      <div class="btns" id="modeButtons">
        <button data-mode="200">200 OK (Healthy)</button>
        <button data-mode="429">429 Rate Limit</button>
        <button data-mode="500">500 Error (Retry)</button>
        <button data-mode="400" class="danger">400 Bad (DLQ)</button>
        <button data-mode="flaky">Flaky (50% 500)</button>
      </div>
      <div class="inbox" id="inbox"></div>
    </section>

    <section class="card full">
      <h2>
        <span>3. Events &amp; Delivery Logs (Click any row to inspect attempts)</span>
        <span class="muted" style="font-size:11px;text-transform:none;">Auto-refreshing every 700ms</span>
      </h2>
      <div style="overflow-x:auto;">
        <table>
          <thead>
            <tr>
              <th>Event ID</th>
              <th>Type</th>
              <th>Idempotency Key</th>
              <th>Status</th>
              <th>Attempts</th>
              <th>Last Error</th>
              <th>Updated</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="eventsBody"></tbody>
        </table>
      </div>
      <div class="drawer" id="detailDrawer"></div>
    </section>
  </main>

  <script>
    let selectedEventId = null;
    let demoReceiverUrl = '';

    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function randomKey() {
      return 'order-' + Math.random().toString(36).slice(2, 8);
    }

    document.getElementById('idemKey').value = randomKey();
    document.getElementById('btnNewKey').onclick = () => {
      document.getElementById('idemKey').value = randomKey();
    };

    function setToast(msg) {
      document.getElementById('producerToast').textContent = msg;
    }

    async function api(path, opts = {}) {
      const res = await fetch(path, opts);
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch {}
      return { status: res.status, ok: res.ok, data };
    }

    async function loadEndpoints() {
      const res = await api('/endpoints');
      if (!res.ok) return;
      const select = document.getElementById('endpointSelect');
      const prev = select.value;
      select.innerHTML = '';
      for (const ep of res.data.endpoints) {
        const opt = document.createElement('option');
        opt.value = ep.id;
        opt.textContent = ep.url + ' (' + ep.rate_limit_per_sec + '/s) — ' + ep.id.slice(0, 8);
        select.appendChild(opt);
      }
      if (prev && [...select.options].some(o => o.value === prev)) {
        select.value = prev;
      }
    }

    async function createEndpoint(url) {
      const res = await api('/endpoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, rate_limit_per_sec: 5, rate_limit_burst: 5 }),
      });
      if (!res.ok) {
        setToast('Error ' + res.status + ': ' + JSON.stringify(res.data));
        return;
      }
      await loadEndpoints();
      document.getElementById('endpointSelect').value = res.data.id;
      setToast('Endpoint created (' + res.data.id.slice(0, 8) + ') | HMAC Secret: ' + res.data.secret);
    }

    document.getElementById('btnDemoEndpoint').onclick = () => {
      createEndpoint(demoReceiverUrl || (location.origin + '/_demo/receiver'));
    };

    document.getElementById('btnCreateCustom').onclick = () => {
      const url = document.getElementById('customUrl').value.trim();
      if (url) createEndpoint(url);
    };

    async function sendSingleEvent(keyOverride) {
      const endpoint_id = document.getElementById('endpointSelect').value;
      if (!endpoint_id) {
        setToast('Create an endpoint first (click "+ 1-Click Demo Endpoint").');
        return;
      }
      let payload;
      try {
        payload = JSON.parse(document.getElementById('payloadInput').value);
      } catch {
        setToast('Invalid JSON payload.');
        return;
      }
      const keyInput = document.getElementById('idemKey');
      const idempotency_key = keyOverride || keyInput.value.trim() || randomKey();
      keyInput.value = idempotency_key;

      const res = await api('/events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint_id,
          idempotency_key,
          event_type: document.getElementById('eventType').value.trim() || 'order.paid',
          payload,
        }),
      });
      setToast('POST /events -> HTTP ' + res.status + ' | ' + JSON.stringify(res.data));
      if (res.ok && res.data.event_id) {
        selectedEventId = res.data.event_id;
      }
      await refreshAll();
    }

    document.getElementById('btnSendEvent').onclick = () => {
      document.getElementById('idemKey').value = randomKey();
      sendSingleEvent();
    };
    document.getElementById('btnSendDup').onclick = () => sendSingleEvent();

    document.getElementById('btnSendBurst').onclick = async () => {
      const endpoint_id = document.getElementById('endpointSelect').value;
      if (!endpoint_id) {
        setToast('Create an endpoint first.');
        return;
      }
      let payload;
      try {
        payload = JSON.parse(document.getElementById('payloadInput').value);
      } catch {
        setToast('Invalid JSON payload.');
        return;
      }
      const prefix = 'burst-' + Math.random().toString(36).slice(2, 6);
      const jobs = Array.from({ length: 15 }, (_, i) =>
        api('/events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            endpoint_id,
            idempotency_key: prefix + '-' + i,
            event_type: document.getElementById('eventType').value.trim() || 'order.paid',
            payload: { ...payload, batch_index: i },
          }),
        })
      );
      await Promise.all(jobs);
      setToast('Sent 15 concurrent events (endpoint limit: 5/sec, burst: 5). Watch Redis rate-limit pacing!');
      await refreshAll();
    };

    document.getElementById('modeButtons').onclick = async (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (!btn) return;
      await api('/_demo/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: btn.dataset.mode }),
      });
      await refreshDemo();
    };

    document.getElementById('btnClearInbox').onclick = async () => {
      await api('/_demo/clear', { method: 'POST' });
      await refreshDemo();
    };

    async function replayEvent(id, ev) {
      ev.stopPropagation();
      const res = await api('/events/' + id + '/replay', { method: 'POST' });
      setToast('POST /events/' + id.slice(0, 8) + '/replay -> HTTP ' + res.status);
      selectedEventId = id;
      await refreshAll();
    }

    async function refreshHealth() {
      const res = await api('/health');
      const pill = document.getElementById('healthPill');
      if (res.ok) {
        pill.innerHTML = 'PG: <strong style="color:var(--green)">ok</strong> · Redis: <strong style="color:var(--green)">ok</strong>';
      } else {
        pill.innerHTML = '<strong style="color:var(--red)">offline</strong>';
      }
    }

    async function refreshDemo() {
      const res = await api('/_demo/state');
      if (!res.ok) return;
      demoReceiverUrl = res.data.receiver_url;
      document.getElementById('receiverUrlLabel').textContent = demoReceiverUrl;

      for (const btn of document.querySelectorAll('#modeButtons button')) {
        btn.classList.toggle('active', btn.dataset.mode === res.data.mode);
      }

      const inbox = document.getElementById('inbox');
      if (res.data.received.length === 0) {
        inbox.innerHTML = '<div class="muted" style="font-size:12px;">No deliveries received yet.</div>';
        return;
      }

      inbox.innerHTML = res.data.received.map((hit) => {
        const badgeCls = hit.responded_status >= 200 && hit.responded_status < 300 ? 'b-delivered' : (hit.responded_status === 400 ? 'b-dead_letter' : 'b-retrying');
        return '<div class="hit">' +
          '<div class="hit-top">' +
            '<span class="mono"><strong>' + esc(hit.event_type) + '</strong> (attempt #' + esc(hit.attempt) + ')</span>' +
            '<span class="badge ' + badgeCls + '">HTTP ' + esc(hit.responded_status) + '</span>' +
          '</div>' +
          '<div class="mono muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Sig: ' + esc(hit.signature) + '</div>' +
        '</div>';
      }).join('');
    }

    async function refreshEvents() {
      const res = await api('/events?limit=25');
      if (!res.ok) return;
      const s = res.data.summary;
      document.getElementById('cntPending').textContent = s.pending + s.processing;
      document.getElementById('cntRetrying').textContent = s.retrying;
      document.getElementById('cntDelivered').textContent = s.delivered;
      document.getElementById('cntDead').textContent = s.dead_letter;

      const tbody = document.getElementById('eventsBody');
      tbody.innerHTML = res.data.events.map((ev) => {
        const cls = 'b-' + ev.status;
        return '<tr class="clickable" data-id="' + esc(ev.id) + '">' +
          '<td class="mono">' + esc(ev.id.slice(0, 8)) + '</td>' +
          '<td class="mono">' + esc(ev.event_type) + '</td>' +
          '<td class="mono">' + esc(ev.idempotency_key) + '</td>' +
          '<td><span class="badge ' + cls + '">' + esc(ev.status) + '</span></td>' +
          '<td class="mono">' + esc(ev.attempts) + '/' + esc(ev.max_attempts) + '</td>' +
          '<td class="mono muted">' + esc(ev.last_error || '—') + '</td>' +
          '<td class="muted">' + new Date(ev.updated_at).toLocaleTimeString() + '</td>' +
          '<td>' + (ev.status !== 'processing' ? '<button class="replay-btn" data-id="' + esc(ev.id) + '">Replay</button>' : '') + '</td>' +
        '</tr>';
      }).join('');

      for (const row of tbody.querySelectorAll('tr[data-id]')) {
        row.onclick = () => {
          selectedEventId = row.dataset.id;
          refreshSelectedDetail();
        };
      }
      for (const btn of tbody.querySelectorAll('.replay-btn')) {
        btn.onclick = (ev) => replayEvent(btn.dataset.id, ev);
      }

      if (selectedEventId) {
        await refreshSelectedDetail();
      }
    }

    async function refreshSelectedDetail() {
      if (!selectedEventId) return;
      const drawer = document.getElementById('detailDrawer');
      const res = await api('/events/' + selectedEventId);
      if (!res.ok) {
        drawer.classList.remove('open');
        return;
      }
      drawer.classList.add('open');
      const ev = res.data;
      const logsHtml = ev.delivery_logs.length === 0
        ? '<div class="muted" style="font-size:12px;">No delivery attempts logged yet.</div>'
        : '<table><thead><tr><th>Attempt</th><th>HTTP</th><th>Latency</th><th>Succeeded</th><th>Response</th><th>Error</th><th>Time</th></tr></thead><tbody>' +
          ev.delivery_logs.map((l) =>
            '<tr>' +
              '<td class="mono">#' + esc(l.attempt_number) + '</td>' +
              '<td class="mono">' + esc(l.http_status ?? 'ERR') + '</td>' +
              '<td class="mono">' + esc(l.latency_ms) + ' ms</td>' +
              '<td>' + (l.succeeded ? '<span style="color:var(--green)">true</span>' : '<span style="color:var(--red)">false</span>') + '</td>' +
              '<td class="mono muted">' + esc(l.response_snippet || '—') + '</td>' +
              '<td class="mono muted">' + esc(l.error_message || '—') + '</td>' +
              '<td class="muted">' + new Date(l.created_at).toLocaleTimeString() + '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';

      drawer.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
          '<div class="mono"><strong>Event ' + esc(ev.id) + '</strong> · status: <span class="badge b-' + esc(ev.status) + '">' + esc(ev.status) + '</span></div>' +
          '<button id="closeDrawerBtn">Close</button>' +
        '</div>' +
        logsHtml;

      document.getElementById('closeDrawerBtn').onclick = () => {
        selectedEventId = null;
        drawer.classList.remove('open');
      };
    }

    async function refreshAll() {
      await Promise.all([refreshHealth(), refreshDemo(), refreshEvents()]);
    }

    (async () => {
      await loadEndpoints();
      await refreshAll();
      setInterval(() => {
        loadEndpoints();
        refreshAll();
      }, 700);
    })();
  </script>
</body>
</html>`;

export function registerUiRoute(app: FastifyInstance): void {
  app.get('/', { logLevel: 'silent' }, async (_request, reply) => {
    return reply.type('text/html; charset=utf-8').send(CONSOLE_HTML);
  });
}

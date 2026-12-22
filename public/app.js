// Dashboard: app state, live updates (SSE) and rendering.
(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const SLOW_MS = 1200;

  const App = {
    info: null,
    calls: new Map(),
    partials: new Map(),
    focusId: null, // call shown on the Talk view
    selectedId: null, // call shown on the Calls view
    ownCallId: null, // the browser call this tab is running
  };
  window.App = App;

  // --- views ---------------------------------------------------------------
  document.querySelectorAll('.tab').forEach((tab) =>
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => {
        t.classList.toggle('is-on', t === tab);
        t.setAttribute('aria-selected', t === tab);
      });
      document.querySelectorAll('.view').forEach((v) => v.classList.toggle('is-on', v.id === 'view-' + tab.dataset.view));
      if (tab.dataset.view === 'calls') renderCalls();
    })
  );

  // --- boot ----------------------------------------------------------------
  async function boot() {
    const info = await fetch('/api/state').then((r) => r.json());
    App.info = info;
    document.title = info.appName;
    $('appName').textContent = info.appName;
    $('agentName').textContent = info.agentName;

    const live = info.mode === 'live';
    $('brainPill').className = 'pill ' + (live ? 'ok' : 'warn');
    $('brainName').textContent = live ? info.brain : 'Demo';
    $('brainPill').title = live ? 'Gemini model' : 'Offline demo brain. Add GEMINI_API_KEY for the real model.';

    $('phonePill').className = 'pill ' + (info.twilioReady ? 'ok' : 'warn');
    $('phoneName').textContent = info.twilioReady ? info.phoneNumber : 'Not set';
    $('dialNumber').textContent = info.phoneNumber || 'Not connected yet';
    $('dialNumber').classList.toggle('muted', !info.phoneNumber);
    $('callMeCode').hidden = !info.callMeLocked;

    for (const c of info.calls) App.calls.set(c.id, c);
    const liveCall = info.calls.find((c) => c.status === 'live');
    if (liveCall) App.focusId = liveCall.id;
    renderAll();
    listen();
    setInterval(tick, 1000);
  }

  function listen() {
    const es = new EventSource('/api/events');
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === 'caller.partial') {
        App.partials.set(e.callId, e.text);
        if (e.callId === App.focusId) renderLive();
        return;
      }
      if (e.call) App.calls.set(e.callId, e.call);
      if (e.type === 'turn.added' && e.turn.role === 'caller') App.partials.delete(e.callId);
      if (e.type === 'call.started') {
        const focused = App.calls.get(App.focusId);
        // Follow new calls unless this tab is busy with its own call.
        if (!App.ownCallId && (!focused || focused.status !== 'live')) App.focusId = e.callId;
      }
      if (e.callId === App.focusId) renderLive();
      $('callCount').textContent = App.calls.size;
      if (document.getElementById('view-calls').classList.contains('is-on')) renderCalls();
    };
  }

  // --- rendering -----------------------------------------------------------
  function turnHTML(call, t) {
    const at = clock(t.at - call.startedAt);
    const who = t.role === 'agent' ? App.info?.agentName || 'Agent' : 'Caller';
    let body;
    if (t.role === 'agent' && !t.text && (t.status === 'thinking' || t.status === 'tool')) {
      body = '<span class="thinking"><i></i><i></i><i></i></span>';
    } else if (t.interrupted) {
      const heard = t.heard || '';
      const i = heard ? t.text.indexOf(heard) : -1;
      body =
        i === 0
          ? `${esc(heard)}<span class="unheard">${esc(t.text.slice(heard.length))}</span>`
          : `<span class="unheard">${esc(t.text)}</span>`;
      body += '<span class="cut">interrupted</span>';
    } else {
      body = esc(t.text);
    }
    let lat = t.role === 'agent' && t.firstTokenMs != null ? `<span class="lat mono">${t.firstTokenMs} ms</span>` : '';
    const primary = App.info?.brain;
    if (t.model && t.model !== primary) lat += `<span class="lat" title="Main model was busy or slow">via ${esc(t.model.replace('gemini-', ''))}</span>`;
    return `<li class="turn ${t.role}"><div class="who"><b>${esc(who)}</b>${at}${lat}</div><div class="bubble">${body}</div></li>`;
  }

  function toolsHTML(call, turnId) {
    const tools = call.events.filter((e) => e.kind === 'tool' && e.turnId === turnId);
    if (!tools.length) return '';
    return (
      '<li class="tool">' +
      tools
        .map((e) => {
          const title = esc(JSON.stringify({ args: e.args, result: e.result }, null, 1));
          return `<span class="tool-chip" title="${title}"><span class="mono">${esc(e.name)}</span><small>${e.ms} ms</small></span>`;
        })
        .join('') +
      '</li>'
    );
  }

  function transcriptHTML(call, withPartial) {
    let html = '';
    for (const t of call.turns) {
      if (t.status === 'skipped') continue;
      html += turnHTML(call, t);
      if (t.role === 'agent') html += toolsHTML(call, t.id);
    }
    const p = withPartial && App.partials.get(call.id);
    if (p && call.status === 'live') html += `<li class="turn caller partial"><div class="who"><b>Caller</b>…</div><div class="bubble">${esc(p)}</div></li>`;
    for (const e of call.events.filter((x) => x.kind === 'error')) html += `<li class="sys" title="${esc(e.detail)}">Problem: ${esc(e.detail.slice(0, 140))}</li>`;
    if (call.status === 'ended') html += `<li class="sys">Call ended${call.outcome ? ' · ' + esc(call.outcome) : ''}</li>`;
    return html;
  }

  function renderMetrics(call) {
    const s = call?.stats;
    $('mP50').textContent = s?.p50 ?? '–';
    $('mP90').textContent = s?.p90 ?? '–';
    $('mInt').textContent = s?.interruptions ?? 0;
    $('mTools').textContent = s?.toolCalls ?? 0;
    const lat = (call?.turns || []).filter((t) => t.role === 'agent' && t.firstTokenMs != null).slice(-28);
    const max = Math.max(800, ...lat.map((t) => t.firstTokenMs));
    $('spark').innerHTML = lat.length
      ? lat.map((t) => `<i class="${t.firstTokenMs > SLOW_MS ? 'slow' : ''}" style="height:${Math.max(6, (t.firstTokenMs / max) * 100)}%" title="${t.firstTokenMs} ms"></i>`).join('')
      : '<span class="none">Latency per reply appears here</span>';
  }

  function renderLive() {
    const call = App.calls.get(App.focusId);
    renderMetrics(call);
    if (!call) return;
    const list = $('transcript');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    list.innerHTML = transcriptHTML(call, true);
    if (nearBottom) list.scrollTop = list.scrollHeight;
    const kind = call.channel === 'phone' ? 'Phone call' : 'Browser test call';
    $('liveMeta').textContent = `${kind} · ${call.status === 'live' ? 'live' : 'ended'} · ${clock(call.stats.durationMs)}`;
  }

  function renderCalls() {
    const calls = [...App.calls.values()].sort((a, b) => b.startedAt - a.startedAt);
    $('callList').innerHTML = calls.length
      ? calls
          .map((c) => {
            const when = new Date(c.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            const title = c.channel === 'phone' ? c.from : 'Browser test';
            const tag = c.status === 'live' ? '<span class="live-tag">Live</span>' : `<span class="m mono">${clock(c.stats.durationMs)}</span>`;
            return `<li class="call-item ${c.id === App.selectedId ? 'is-on' : ''}" data-id="${esc(c.id)}"><span class="t">${esc(title)}</span>${tag}<span class="m">${when} · ${c.stats.callerTurns} turns · ${c.stats.toolCalls} actions</span></li>`;
          })
          .join('')
      : '<li class="empty hint">Calls will be listed here.</li>';
    $('callList').querySelectorAll('.call-item').forEach((el) =>
      el.addEventListener('click', () => {
        App.selectedId = el.dataset.id;
        renderCalls();
      })
    );

    const call = App.calls.get(App.selectedId);
    if (!call) return;
    const s = call.stats;
    $('callDetail').innerHTML = `
      <div class="detail-head">
        <div><p class="eyebrow">${call.channel === 'phone' ? 'Phone call' : 'Browser test call'} · ${new Date(call.startedAt).toLocaleString()}</p>
        <h2>${esc(call.channel === 'phone' ? call.from : 'Test call')}</h2></div>
        <div class="detail-stats">
          <div><b>${clock(s.durationMs)}</b><span>length</span></div>
          <div><b>${s.p50 ?? '–'}</b><span>ms first word</span></div>
          <div><b>${s.interruptions}</b><span>interruptions</span></div>
          <div><b>${s.toolCalls}</b><span>actions</span></div>
        </div>
      </div>
      <ol class="transcript">${transcriptHTML(call, false)}</ol>`;
  }

  function renderAll() {
    renderLive();
    $('callCount').textContent = App.calls.size;
  }

  function tick() {
    const call = App.calls.get(App.focusId);
    if (call && call.status === 'live') {
      $('timer').textContent = clock(Date.now() - call.startedAt);
    }
  }

  App.focus = (id) => {
    App.focusId = id;
    renderLive();
  };
  App.render = renderLive;

  // --- call me -------------------------------------------------------------
  $('callMeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('callMeMsg');
    msg.textContent = 'Calling…';
    try {
      const r = await fetch('/api/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: $('callMeTo').value, code: $('callMeCode').value }),
      });
      const j = await r.json();
      msg.textContent = r.ok ? 'Your phone should ring in a few seconds.' : j.error || 'Could not place the call.';
    } catch {
      msg.textContent = 'Could not reach the server.';
    }
  });

  boot().catch((err) => console.error(err));
})();

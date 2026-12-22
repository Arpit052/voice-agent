// End-to-end check: pretends to be Twilio Conversation Relay against the real
// server (offline demo brain), plus unit checks for Gemini parsing and
// Twilio signatures. Run: npm test
process.env.GEMINI_API_KEY = '';
process.env.TWILIO_AUTH_TOKEN = '';
process.env.PORT = '0';

const assert = require('assert');
const WebSocket = require('ws');
const { server } = require('../server');

let passed = 0;
const ok = (cond, label) => {
  assert.ok(cond, label);
  passed++;
  console.log('  ✓ ' + label);
};

function client(port, path = '/relay') {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const inbox = [];
  let waiter = null;
  ws.on('message', (d) => {
    inbox.push(JSON.parse(d.toString()));
    if (waiter) waiter();
  });
  const sendJ = (o) => ws.send(JSON.stringify(o));
  // Collect tokens until a text message with last=true (one agent turn).
  const turn = (timeout = 4000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('turn timeout')), timeout);
      const check = () => {
        const i = inbox.findIndex((m) => m.type === 'text' && m.last);
        if (i === -1) return;
        const msgs = inbox.splice(0, i + 1);
        clearTimeout(t);
        waiter = null;
        resolve(msgs.filter((m) => m.type === 'text').map((m) => m.token).join(''));
      };
      waiter = check;
      check();
    });
  const next = (type, timeout = 12000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(type + ' timeout')), timeout);
      const check = () => {
        const i = inbox.findIndex((m) => m.type === type);
        if (i === -1) return;
        clearTimeout(t);
        waiter = null;
        resolve(inbox.splice(i, 1)[0]);
      };
      waiter = check;
      check();
    });
  return { ws, sendJ, turn, next, inbox, open: new Promise((r) => ws.on('open', r)) };
}

async function getJSON(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  return r.json();
}

async function main() {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  console.log('Phone call over /relay (demo brain)');

  const c = client(port);
  await c.open;
  c.sendJ({ type: 'setup', sessionId: 'VX1', callSid: 'CA_test_1', from: '+919800000000', to: '+15550000000' });
  await new Promise((r) => setTimeout(r, 50));
  let s = await getJSON(port, '/api/state');
  ok(s.calls[0]?.id === 'CA_test_1' && s.calls[0].turns[0].greeting, 'setup creates a live call and records the greeting');

  c.sendJ({ type: 'prompt', voicePrompt: 'I want to', last: false });
  c.sendJ({ type: 'prompt', voicePrompt: 'I want to book an appointment', lang: 'en-IN', last: true });
  let reply = await c.turn();
  ok(/one moment/i.test(reply) && /10:00 am/.test(reply), 'tool turn: filler first, then real slots (' + reply.trim() + ')');

  c.sendJ({ type: 'prompt', voicePrompt: 'yes the first one please', last: true });
  reply = await c.turn();
  ok(/booked/i.test(reply) && /reference/i.test(reply), 'booking tool runs and confirms');

  // Barge-in: caller interrupts mid-reply.
  c.sendJ({ type: 'prompt', voicePrompt: 'what are your timings', last: true });
  await new Promise((r) => setTimeout(r, 300));
  c.sendJ({ type: 'interrupt', utteranceUntilInterrupt: 'We are open from', durationUntilInterruptMs: 900 });
  await new Promise((r) => setTimeout(r, 100));
  s = await getJSON(port, '/api/calls/CA_test_1');
  const cut = s.turns.filter((t) => t.interrupted);
  ok(cut.length === 1 && cut[0].heard === 'We are open from', 'interrupt marks the turn and stores what the caller heard');

  c.inbox.length = 0;
  c.sendJ({ type: 'prompt', voicePrompt: 'ok thanks bye', last: true });
  reply = await c.turn();
  ok(/goodbye/i.test(reply), 'goodbye is spoken');
  const end = await c.next('end');
  ok(JSON.parse(end.handoffData).reason === 'agent-ended', 'agent ends the call after the goodbye');

  s = await getJSON(port, '/api/calls/CA_test_1');
  ok(s.status === 'ended' && s.stats.toolCalls === 3 && s.stats.interruptions === 1, `stats: ${s.stats.toolCalls} tools, ${s.stats.interruptions} interruption, p50 ${s.stats.p50} ms`);
  ok(s.stats.p50 != null && s.stats.p50 < 1000, 'first-token latency is measured per turn');
  c.ws.close();

  console.log('Browser caller over /browser');
  const b = client(port, '/browser');
  await b.open;
  b.sendJ({ type: 'setup', from: 'browser' });
  const greet = await b.turn();
  ok(/thanks for calling/i.test(greet), 'browser session hears the greeting from the server');
  b.sendJ({ type: 'prompt', voicePrompt: 'please cut the call', last: true });
  const bye = await b.turn(1500);
  const endMsg = await b.next('end', 1500);
  ok(/goodbye/i.test(bye) && endMsg, '"cut the call" hangs up at once, without waiting on the model');
  b.ws.close();

  console.log('HTTP');
  const tw = await fetch(`http://127.0.0.1:${port}/twiml`, { method: 'POST', body: 'CallSid=CA1&From=%2B91' });
  const xml = await tw.text();
  ok(tw.status === 200 && xml.includes('<ConversationRelay') && xml.includes('/relay'), 'TwiML opens Conversation Relay');
  const bad = await fetch(`http://127.0.0.1:${port}/api/call`, { method: 'POST', body: JSON.stringify({ to: '123' }) });
  ok(bad.status === 400 || bad.status === 500, 'call-me rejects bad input');

  console.log('Units');
  // Twilio's documented example signature.
  process.env.TWILIO_AUTH_TOKEN = '12345';
  const config = require('../src/config');
  config.twilio.authToken = '12345';
  const { expectedSignature } = require('../src/twilio');
  const sig = expectedSignature('https://mycompany.com/myapp.php?foo=1&bar=2', {
    CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212',
  });
  ok(sig === '0/KCTR6DLpKmkAf8muzZqo1nDgQ=', "Twilio signature matches Twilio's documented example");

  // Gemini SSE parsing with a fake response.
  const realFetch = global.fetch;
  global.fetch = async () => {
    const lines = [
      { candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'Sure, ' }] } }] },
      { candidates: [{ content: { parts: [{ text: 'checking.' }, { functionCall: { name: 'check_availability', args: { day: 'today' } }, thoughtSignature: 'abc' }] } }] },
    ].map((j) => `data: ${JSON.stringify(j)}\r\n\r\n`);
    const body = (async function* () {
      for (const l of lines) yield Buffer.from(l);
    })();
    return { ok: true, body };
  };
  config.gemini.apiKey = 'test';
  const gemini = require('../src/llm/gemini');
  const out = [];
  for await (const ev of gemini.streamReply({ system: 's', history: [{ role: 'user', text: 'hi' }], tools: [] })) out.push(ev);
  global.fetch = realFetch;
  ok(out.map((e) => e.text || '').join('') === 'Sure, checking.' && !out.some((e) => e.text === 'hidden'), 'Gemini stream: text kept, thinking dropped');
  ok(out.at(-1).type === 'tool_call' && out.at(-1).part.thoughtSignature === 'abc', 'Gemini stream: tool call keeps its thought signature');

  // Race: primary is overloaded -> the next model answers; a slow model is
  // overtaken by a faster one.
  const tried = [];
  global.fetch = async (url) => {
    const m = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    tried.push(m);
    if (m === config.gemini.model) return { ok: false, status: 503, text: async () => '{"error":{"message":"The model is overloaded."}}' };
    const body = (async function* () {
      yield Buffer.from(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hi!' }] } }] })}\n\n`);
    })();
    return { ok: true, body };
  };
  process.env.GEMINI_FALLBACK_MODELS = 'backup-model,third-model';
  const out2 = [];
  for await (const ev of gemini.streamReply({ system: 's', history: [{ role: 'user', text: 'hi' }], tools: [] })) out2.push(ev);
  ok(tried[0] === config.gemini.model && tried[1] === 'backup-model', 'busy main model: next model starts at once (' + tried.join(' > ') + ')');
  ok(out2[0].type === 'meta' && out2[0].model === 'backup-model' && out2.at(-1).text === 'Hi!', 'fallback model answers and is reported');

  tried.length = 0;
  global.fetch = async (url, opts) => {
    const m = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    tried.push(m);
    if (m === config.gemini.model) {
      // hangs until cancelled
      return new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    const body = (async function* () {
      yield Buffer.from(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Fast' }] } }] })}\n\n`);
    })();
    return { ok: true, body };
  };
  const t1 = Date.now();
  const out3 = [];
  for await (const ev of gemini.streamReply({ system: 's', history: [], tools: [] })) out3.push(ev);
  const took = Date.now() - t1;
  ok(out3[0].model === 'backup-model' && took < 2500, `slow main model is overtaken after the hedge delay (${took} ms)`);

  // A model that rejects a thinking setting gets the next one, same model.
  const sent = [];
  global.fetch = async (url, opts) => {
    sent.push(JSON.parse(opts.body).generationConfig.thinkingConfig || null);
    if (sent.length === 1) return { ok: false, status: 400, text: async () => '{"error":{"message":"Thinking level minimal is not supported for this model."}}' };
    const body = (async function* () {
      yield Buffer.from(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Ok' }] } }] })}\n\n`);
    })();
    return { ok: true, body };
  };
  config.gemini.model = 'thinky-model';
  for await (const _ of gemini.streamReply({ system: 's', history: [], tools: [] }));
  ok(sent[0]?.thinkingLevel === 'minimal' && sent[1]?.thinkingBudget === 0, 'unsupported thinking setting: falls back to the next fastest one');

  // A config error (bad key) fails fast instead of retrying.
  tried.length = 0;
  global.fetch = async (url) => {
    tried.push(url);
    return { ok: false, status: 403, text: async () => '{"error":{"message":"API key not valid."}}' };
  };
  let err;
  try {
    for await (const _ of gemini.streamReply({ system: 's', history: [], tools: [] }));
  } catch (e) {
    err = e;
  }
  global.fetch = realFetch;
  ok(tried.length === 1 && /403/.test(err.message) && /API key not valid/.test(err.message), 'bad key fails fast with a clear message');

  console.log(`\n${passed} checks passed`);
  server.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});

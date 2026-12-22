// In-browser test caller. Speaks the same Conversation Relay protocol as a
// phone call, so it exercises the exact server path Twilio uses:
// browser speech-to-text -> prompt -> agent -> text tokens -> browser TTS.
(function () {
  const $ = (id) => document.getElementById(id);
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const synth = window.speechSynthesis;

  let ws = null;
  let live = false;
  let muted = false;
  let rec = null;
  let mic = null; // { stream, ctx, analyser }
  let endPending = false;
  let ignoreTokens = false;

  // speech-out state for the current agent turn
  let pending = ''; // tokens not yet spoken (waiting for a sentence end)
  let queue = []; // sentences ready to speak
  let speaking = false;
  let turnText = ''; // everything the agent said this turn
  let heard = ''; // what has actually been spoken aloud this turn
  let utterStart = 0;
  let current = null; // { text, idx }
  let newTurn = true;
  let awaitingReply = false;

  const callBtn = $('callBtn');
  const setOrb = (state, label) => {
    window.Orb?.setState(state);
    if (label != null) $('orbState').textContent = label;
  };

  if (!SR) $('talkHint').textContent = 'Voice input needs Chrome or Edge. You can still type as the caller and hear the agent.';

  // --- call lifecycle ------------------------------------------------------
  callBtn.addEventListener('click', () => (live ? hangup('You hung up') : start()));

  function start() {
    const id = 'B' + Math.random().toString(36).slice(2, 10);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/browser`);
    live = true;
    endPending = false;
    ignoreTokens = false;
    resetSpeech();
    setUI(true);
    setOrb('thinking', 'Connecting…');

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'setup', sessionId: id, callSid: id, from: 'browser' }));
      window.App.ownCallId = id;
      window.App.focus(id);
    };
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.type === 'text') onToken(msg.token, msg.last);
      if (msg.type === 'end') {
        endPending = true;
        if (!speaking && !queue.length) hangup('Call ended');
      }
    };
    ws.onclose = (e) => {
      if (live) hangup(e.code === 1006 ? 'Could not connect. Too many test calls? Try again shortly.' : 'Call ended');
    };

    startMic();
    startRecognition();
  }

  function hangup(label) {
    live = false;
    endPending = false;
    current?.cancel?.();
    try { ws && ws.readyState <= 1 && ws.close(); } catch {}
    ws = null;
    try { rec && rec.stop(); } catch {}
    rec = null;
    synth && synth.cancel();
    if (mic) {
      mic.stream.getTracks().forEach((t) => t.stop());
      mic.ctx.close();
      mic = null;
    }
    resetSpeech();
    window.App.ownCallId = null;
    setUI(false);
    setOrb('idle', label || 'Ready when you are');
    window.Orb?.setLevel(0);
  }

  function setUI(on) {
    callBtn.classList.toggle('is-live', on);
    $('callLabel').textContent = on ? 'Hang up' : 'Start a test call';
    $('muteBtn').disabled = !on;
    $('typeInput').disabled = !on;
    document.querySelector('.btn-send').disabled = !on;
    if (!on) {
      muted = false;
      $('muteBtn').setAttribute('aria-pressed', 'false');
    }
  }

  $('muteBtn').addEventListener('click', () => {
    muted = !muted;
    $('muteBtn').setAttribute('aria-pressed', String(muted));
    if (muted) {
      try { rec && rec.stop(); } catch {}
    } else startRecognition();
  });

  // --- agent speech out ----------------------------------------------------
  function resetSpeech() {
    pending = '';
    queue = [];
    speaking = false;
    turnText = '';
    heard = '';
    current = null;
    newTurn = true;
    awaitingReply = false;
  }

  function onToken(token, last) {
    if (ignoreTokens) return;
    if (newTurn) {
      turnText = '';
      heard = '';
      newTurn = false;
    }
    awaitingReply = false;
    turnText += token;
    pending += token;
    // Speak sentence by sentence as soon as each one is complete.
    let m;
    while ((m = pending.match(/^[\s\S]*?[.!?।](\s|$)/))) {
      enqueue(m[0]);
      pending = pending.slice(m[0].length);
    }
    if (last) {
      enqueue(pending);
      pending = '';
      newTurn = true;
    }
  }

  function enqueue(text) {
    if (!text.trim()) return;
    queue.push(text.trim());
    if (!speaking) speakNext();
  }

  // --- voice choice for the browser test call -------------------------------
  // Natural/neural voices sound far better than the default robotic ones, so
  // rank them first. The choice is remembered on this device.
  const select = $('voiceSelect');
  let chosen = null;
  const store = {
    get: () => { try { return localStorage.getItem('voice'); } catch { return null; } },
    set: (v) => { try { localStorage.setItem('voice', v); } catch {} },
  };

  function score(v, lang) {
    let s = 0;
    const base = lang.split('-')[0];
    if (v.lang === lang) s += 50;
    else if (v.lang.startsWith(base)) s += 30;
    else if (v.lang.startsWith('hi') || v.lang.startsWith('en')) s += 10;
    if (/natural|neural|online|premium|enhanced/i.test(v.name)) s += 40;
    if (/google/i.test(v.name)) s += 20;
    if (/neerja|prabhat|swara|madhur|aarav|ananya/i.test(v.name)) s += 15;
    if (v.localService === false) s += 5;
    return s;
  }

  function listVoices() {
    if (!synth) return;
    const lang = window.App.info?.voice?.language || 'en-IN';
    const voices = synth
      .getVoices()
      .filter((v) => /^(en|hi)/i.test(v.lang))
      .sort((a, b) => score(b, lang) - score(a, lang));
    if (!voices.length) return;
    const saved = store.get();
    chosen = voices.find((v) => v.voiceURI === saved) || voices[0];
    select.innerHTML = voices
      .map((v) => `<option value="${v.voiceURI.replace(/"/g, '&quot;')}" ${v === chosen ? 'selected' : ''}>${v.name.replace(/</g, '&lt;')} · ${v.lang}</option>`)
      .join('');
  }
  if (synth) {
    listVoices();
    synth.addEventListener?.('voiceschanged', listVoices);
    setTimeout(listVoices, 800);
  } else {
    select.innerHTML = '<option>Speech is not supported in this browser</option>';
  }
  select.addEventListener('change', () => {
    chosen = synth.getVoices().find((v) => v.voiceURI === select.value) || chosen;
    store.set(select.value);
  });
  $('voiceTry').addEventListener('click', () => {
    if (!synth || speaking) return;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(window.App.info?.greeting || 'Hello! How can I help you today?');
    if (chosen) { u.voice = chosen; u.lang = chosen.lang; }
    synth.speak(u);
  });

  function pickVoice(lang) {
    if (chosen) return chosen;
    const voices = synth.getVoices();
    return voices.find((v) => v.lang === lang) || voices.find((v) => v.lang.startsWith(lang.split('-')[0])) || null;
  }

  function speakNext() {
    if (!synth) return;
    const text = queue.shift();
    if (!text) {
      speaking = false;
      if (endPending) return hangup('Call ended');
      if (live) setOrb('listening', muted ? 'Muted' : 'Listening…');
      return;
    }
    speaking = true;
    current = { text, idx: 0 };
    const u = new SpeechSynthesisUtterance(text);
    const lang = window.App.info?.voice?.language || 'en-IN';
    const v = pickVoice(lang);
    u.lang = v ? v.lang : lang;
    if (v) u.voice = v;
    u.rate = 1.04;
    u.onstart = () => {
      utterStart = performance.now();
      setOrb('speaking', 'Speaking');
      window.Orb?.pulse(0.55);
    };
    u.onboundary = (e) => {
      if (current) current.idx = e.charIndex;
      window.Orb?.pulse(0.45 + Math.random() * 0.35);
    };
    // Some browsers never fire onend (no voices installed); don't get stuck.
    let done = false;
    const finish = (spoke) => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      if (spoke) heard += (heard ? ' ' : '') + text;
      current = null;
      speakNext();
    };
    const guard = setTimeout(() => finish(true), 1500 + text.length * 85);
    u.onend = () => finish(true);
    u.onerror = (e) => finish(e.error !== 'interrupted' && e.error !== 'canceled');
    current.cancel = () => {
      done = true;
      clearTimeout(guard);
    };
    synth.speak(u);
  }

  // Caller started talking over the agent.
  function bargeIn() {
    if (!speaking && !queue.length) return;
    const partial = current ? current.text.slice(0, current.idx) : '';
    const said = (heard + ' ' + partial).trim();
    queue = [];
    pending = '';
    current?.cancel?.();
    current = null;
    speaking = false;
    synth.cancel();
    ignoreTokens = true; // drop the rest of the cut-off reply
    newTurn = true;
    send({ type: 'interrupt', utteranceUntilInterrupt: said, durationUntilInterruptMs: Math.round(performance.now() - utterStart) });
    setOrb('listening', 'Listening…');
  }

  // --- caller speech in ----------------------------------------------------
  const words = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);
  // Speakers can leak the agent's own voice into the mic; skip that.
  function isEcho(text) {
    if (!speaking && !queue.length) return false;
    const w = words(text);
    if (!w.length) return true;
    const said = new Set(words(turnText));
    return w.filter((x) => said.has(x)).length / w.length >= 0.6;
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function sendFinal(text) {
    text = text.trim();
    if (!text) return;
    if (speaking || queue.length) bargeIn();
    ignoreTokens = false;
    awaitingReply = true;
    send({ type: 'prompt', voicePrompt: text, lang: window.App.info?.voice?.language, last: true });
    setOrb('thinking', 'Thinking…');
  }

  function startRecognition() {
    if (!SR || !live || muted) return;
    rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = window.App.info?.voice?.language || 'en-IN';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0].transcript;
        if (isEcho(text)) continue;
        if (r.isFinal) sendFinal(text);
        else interim += text;
      }
      if (interim) {
        if ((speaking || queue.length) && words(interim).length >= 2) bargeIn();
        send({ type: 'prompt', voicePrompt: interim, last: false });
      }
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed') {
        $('talkHint').textContent = 'Microphone is blocked. Allow it in the address bar, or type below.';
        muted = true;
      }
    };
    rec.onend = () => {
      if (live && !muted) setTimeout(() => live && !muted && startRecognition(), 200); // Chrome stops every so often
    };
    try { rec.start(); } catch {}
  }

  async function startMic() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (!live) return stream.getTracks().forEach((t) => t.stop());
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      mic = { stream, ctx, analyser };
      const buf = new Uint8Array(analyser.fftSize);
      const loop = () => {
        if (!mic) return;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += ((v - 128) / 128) ** 2;
        const rms = Math.sqrt(sum / buf.length);
        if (!speaking && !awaitingReply) window.Orb?.setLevel(muted ? 0 : Math.min(1, rms * 5));
        else if (speaking) window.Orb?.decay();
        requestAnimationFrame(loop);
      };
      loop();
    } catch {
      /* no mic: typing still works */
    }
  }

  // --- typing as the caller ------------------------------------------------
  $('typeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('typeInput');
    sendFinal(input.value);
    input.value = '';
  });

  addEventListener('beforeunload', () => live && hangup());
})();

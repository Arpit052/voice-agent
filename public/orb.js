// The voice orb: a soft, living blob that shows what the agent is doing.
//   idle      slow breathing
//   listening follows the microphone level (violet)
//   thinking  orbiting light
//   speaking  pulses with the agent's speech (aqua)
(function () {
  const canvas = document.getElementById('orb');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const COLORS = {
    idle: [[217, 255, 244], [95, 227, 197], [107, 92, 255]],
    listening: [[236, 232, 255], [169, 155, 255], [70, 110, 255]],
    thinking: [[217, 255, 244], [120, 200, 255], [107, 92, 255]],
    speaking: [[230, 255, 248], [95, 227, 197], [40, 160, 200]],
  };

  let state = 'idle';
  let level = 0; // target 0..1
  let shown = 0; // smoothed
  let mix = COLORS.idle.map((c) => c.slice());
  let size = 0;
  let dpr = 1;

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const r = canvas.getBoundingClientRect();
    size = Math.max(10, r.width);
    canvas.width = size * dpr;
    canvas.height = size * dpr;
  }
  addEventListener('resize', resize);
  resize();

  const lerp = (a, b, t) => a + (b - a) * t;
  const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

  function blob(cx, cy, r, t, wobble, seed) {
    ctx.beginPath();
    const n = 96;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const k =
        Math.sin(a * 3 + t * 1.1 + seed) * 0.5 +
        Math.sin(a * 5 - t * 1.7 + seed * 2) * 0.3 +
        Math.sin(a * 2 + t * 0.6 + seed * 3) * 0.2;
      const rr = r * (1 + k * wobble);
      const x = cx + Math.cos(a) * rr;
      const y = cy + Math.sin(a) * rr;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.closePath();
  }

  function frame(now) {
    const t = reduce ? 0 : now / 1000;
    const target = COLORS[state] || COLORS.idle;
    mix = mix.map((c, i) => c.map((v, j) => lerp(v, target[i][j], 0.06)));

    let want = level;
    if (state === 'idle') want = 0.06 + Math.sin(t * 1.4) * 0.03;
    if (state === 'thinking') want = 0.12;
    shown = lerp(shown, want, state === 'listening' ? 0.25 : 0.12);

    const W = canvas.width;
    const c = W / 2;
    const base = W * 0.27;
    ctx.clearRect(0, 0, W, W);

    // outer glow
    const glow = ctx.createRadialGradient(c, c, base * 0.4, c, c, base * 2);
    glow.addColorStop(0, rgba(mix[1], 0.28 + shown * 0.35));
    glow.addColorStop(1, rgba(mix[2], 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, W);

    // halo rings
    for (let k = 0; k < 3; k++) {
      blob(c, c, base * (1.18 + k * 0.14 + shown * 0.25), t * (0.6 + k * 0.2), 0.05 + shown * 0.08, k * 2.1);
      ctx.strokeStyle = rgba(mix[1], 0.12 - k * 0.03);
      ctx.lineWidth = 1.2 * dpr;
      ctx.stroke();
    }

    // body
    const r = base * (1 + shown * 0.22);
    const body = ctx.createRadialGradient(c - r * 0.35, c - r * 0.4, r * 0.05, c, c, r * 1.15);
    body.addColorStop(0, rgba(mix[0], 1));
    body.addColorStop(0.45, rgba(mix[1], 0.95));
    body.addColorStop(1, rgba(mix[2], 0.9));
    blob(c, c, r, t, 0.03 + shown * 0.12, 0);
    ctx.fillStyle = body;
    ctx.fill();

    // inner sheen
    blob(c - r * 0.18, c - r * 0.22, r * 0.55, t * 1.3, 0.06, 4);
    const sheen = ctx.createRadialGradient(c - r * 0.3, c - r * 0.35, 0, c - r * 0.2, c - r * 0.2, r * 0.6);
    sheen.addColorStop(0, 'rgba(255,255,255,0.55)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen;
    ctx.fill();

    // thinking: orbiting points
    if (state === 'thinking') {
      for (let k = 0; k < 3; k++) {
        const a = t * 2.4 + (k * Math.PI * 2) / 3;
        const x = c + Math.cos(a) * base * 1.45;
        const y = c + Math.sin(a) * base * 1.45;
        const g = ctx.createRadialGradient(x, y, 0, x, y, 10 * dpr);
        g.addColorStop(0, rgba(mix[0], 0.95));
        g.addColorStop(1, rgba(mix[1], 0));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, 10 * dpr, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (!reduce || state !== window.__orbLastState) requestAnimationFrame(frame);
    else setTimeout(() => requestAnimationFrame(frame), 250);
    window.__orbLastState = state;
  }
  requestAnimationFrame(frame);

  window.Orb = {
    setState(s) {
      state = s;
    },
    setLevel(v) {
      level = Math.max(0, Math.min(1, v));
    },
    pulse(v = 0.6) {
      level = Math.max(level, v);
    },
    decay() {
      level *= 0.9;
    },
  };
})();

// Offline stand-in for the LLM (used when GEMINI_API_KEY is not set).
// Follows the persona's demoScript so the full pipeline, tools, interruptions
// and dashboard can be tried with no keys and no cost.
const agent = require('../agent');

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
  });

function describeToolResult(name, result) {
  if (name === 'check_availability') {
    const s = result.open_slots || [];
    if (!s.length) return `Sorry, ${result.day} is fully booked. Shall I check another day?`;
    return `For ${result.day} I have ${s.slice(0, 3).join(', ')}. Which one works for you?`;
  }
  if (name === 'book_appointment') {
    return result.ok ? `Done! You are booked for ${result.slot}. Your reference is ${result.ref.split('').join(' ')}.` : `Sorry, that slot is not available. Shall I check another time?`;
  }
  return 'Okay.';
}

async function* streamReply({ history, signal }) {
  await sleep(220, signal); // roughly a fast model's time to first token
  const last = history[history.length - 1];
  let text;
  let call;

  if (last?.role === 'tool') {
    if (last.name === 'end_call') return;
    text = describeToolResult(last.name, last.result);
  } else {
    const said = last?.text || '';
    const rule = agent.demoScript.find((r) => r.match.test(said));
    if (rule?.say) text = rule.say;
    if (rule?.tool) call = { name: rule.tool, args: rule.args };
    if (!rule) text = 'Sure. I can check open slots or book an appointment for you. What would you like?';
  }

  if (text) {
    for (const word of text.split(/(?<=\s)/)) {
      yield { type: 'text', text: word };
      await sleep(18, signal);
    }
  }
  if (call) yield { type: 'tool_call', name: call.name, args: call.args, part: { functionCall: call } };
}

module.exports = { streamReply, name: 'demo' };

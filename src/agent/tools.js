// Tools the agent can call mid-conversation. Each has a declaration (what the
// model sees) and a handler (what actually runs). Handlers return plain JSON.
// PLACEHOLDER tools for the sample persona; end_call is engine-level and stays.

const bookings = new Map(); // slot -> booking (in memory for now)

const SLOTS = ['10:00 am', '11:30 am', '4:00 pm', '6:30 pm'];

const handlers = {
  async check_availability({ day = 'today' }) {
    const open = SLOTS.filter((s) => !bookings.has(`${day} ${s}`));
    return { day, open_slots: open };
  },

  async book_appointment({ slot, name }) {
    if (!slot) return { ok: false, error: 'slot is required' };
    if (bookings.has(slot)) return { ok: false, error: 'slot already taken' };
    const ref = 'A' + Math.floor(1000 + Math.random() * 9000);
    bookings.set(slot, { slot, name: name || 'Caller', ref });
    return { ok: true, slot, ref };
  },

  // Engine-level: the session hangs up after the goodbye has been spoken.
  async end_call({ reason }) {
    return { ok: true, ending: true, reason: reason || 'done' };
  },
};

const declarations = [
  {
    name: 'check_availability',
    description: 'List open appointment slots for a day.',
    parameters: {
      type: 'object',
      properties: { day: { type: 'string', description: 'today, tomorrow, or a date' } },
      required: ['day'],
    },
  },
  {
    name: 'book_appointment',
    description: 'Book one open slot for the caller. Confirm the slot with the caller first.',
    parameters: {
      type: 'object',
      properties: {
        slot: { type: 'string', description: 'Day and time, e.g. "tomorrow 10:00 am"' },
        name: { type: 'string', description: "Caller's name" },
      },
      required: ['slot', 'name'],
    },
  },
  {
    name: 'end_call',
    description: 'Hang up after saying goodbye, when the caller is done.',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string' } },
    },
  },
];

async function run(name, args, ctx) {
  const fn = handlers[name];
  if (!fn) return { ok: false, error: `unknown tool ${name}` };
  try {
    return await fn(args || {}, ctx);
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

module.exports = { declarations, run };

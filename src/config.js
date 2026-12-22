// Reads settings from the environment (and a local .env file, if present).
const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}
loadDotEnv();

const env = process.env;

const config = {
  port: Number(env.PORT || 3000),
  // Public https URL of this server, e.g. https://my-agent.onrender.com (or an ngrok URL).
  publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),

  appName: env.APP_NAME || 'Untitled agent',

  gemini: {
    apiKey: env.GEMINI_API_KEY || '',
    model: env.GEMINI_MODEL || 'gemini-flash-latest',
  },

  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    phoneNumber: env.TWILIO_PHONE_NUMBER || '',
    validateSignature: env.TWILIO_VALIDATE_SIGNATURE !== '0',
  },

  voice: {
    language: env.VOICE_LANGUAGE || 'en-IN',
    ttsProvider: env.TTS_PROVIDER || 'Google',
    voice: env.TTS_VOICE || 'en-IN-Neural2-A',
    transcriptionProvider: env.STT_PROVIDER || 'Deepgram',
  },

  // Code that unlocks outbound "call me" from the dashboard (protects Twilio credit).
  accessCode: env.APP_PASSCODE || '',
};

config.mode = config.gemini.apiKey ? 'live' : 'demo';
config.twilioReady = Boolean(config.twilio.accountSid && config.twilio.authToken && config.twilio.phoneNumber);

module.exports = config;

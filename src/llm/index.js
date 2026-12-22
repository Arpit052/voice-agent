const config = require('../config');
module.exports = config.mode === 'live' ? require('./gemini') : require('./demo');

const express = require('express');
const cors = require('cors');

function allowedOrigins(env) {
  return new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://injaz.info',
    'https://www.injaz.info',
    ...(env.BUILDSUDAN_FRONTEND_URL || '').split(',').map(value => value.trim()).filter(Boolean),
  ]);
}

// Without CORS headers the browser hides the 503 reason behind a generic CORS error.
function unavailableRouter(env, message) {
  const origins = allowedOrigins(env);
  const router = express.Router();
  router.use(cors({
    origin(origin, callback) {
      callback(origin && !origins.has(origin) ? new Error('CORS origin not allowed') : null, true);
    },
  }));
  router.use((req, res) => res.status(503).json({ message }));
  return router;
}

function startBuildSudanConnection(connect, uri, dbName, { schedule = setTimeout } = {}) {
  function attempt() {
    Promise.resolve().then(() => connect(uri, dbName)).catch(() => {
      // Avoid logging driver errors, which may contain connection details.
      console.error('BuildSudan database connection failed; retrying in 30 seconds');
      const timer = schedule(attempt, 30000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
  }
  attempt();
}

function configError(env) {
  if (env.BUILDSUDAN_ENABLED !== 'true') return 'BuildSudan integration is disabled';
  if (!env.BUILDSUDAN_MONGODB_URI || !env.BUILDSUDAN_DB_NAME || !env.BUILDSUDAN_ADMIN_JWT_SECRET) {
    return 'BuildSudan requires BUILDSUDAN_MONGODB_URI, BUILDSUDAN_DB_NAME and BUILDSUDAN_ADMIN_JWT_SECRET';
  }
  if (!/^mongodb(?:\+srv)?:\/\/\S+$/i.test(env.BUILDSUDAN_MONGODB_URI)) {
    return 'Invalid BUILDSUDAN_MONGODB_URI';
  }
  const name = env.BUILDSUDAN_DB_NAME;
  if (!/^[^/\\ ."$*<>:|?]+$/.test(name)) return 'Invalid BUILDSUDAN_DB_NAME';
  const usersUri = env.MONGODB_URI_USERS || env.MONGODB_URI || '';
  const usersDb = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?/]*)/i.exec(usersUri);
  const reserved = [
    'admin', 'config', 'local', 'test',
    usersDb && decodeURIComponent(usersDb[1]),
    env.MONGODB_DB_RESUME || 'resume',
    env.MONGODB_DB_CARSHOP || 'CarShop',
    env.MONGODB_DB_DELIVERY || 'Delivery',
    env.MONGODB_DB_GROCERIES || 'Groceries',
    env.MONGODB_DB_PROPERTY_MANAGEMENT || 'PropertyManagement',
  ].filter(Boolean).map(value => value.toLowerCase());
  if (reserved.includes(name.toLowerCase())) return 'BUILDSUDAN_DB_NAME must differ from Awaaab databases';
  if (env.JWT_SECRET && env.JWT_SECRET === env.BUILDSUDAN_ADMIN_JWT_SECRET) {
    return 'BuildSudan must use a separate JWT secret';
  }
  return null;
}

async function createBuildSudanRouter(env = process.env, { waitForConnection = false } = {}) {
  try {
    const error = configError(env);
    if (error) return unavailableRouter(env, error);
    const integration = await import('../buildSudan/router.js');
    const router = integration.createRouter(env);
    if (waitForConnection) {
      await integration.connect(env.BUILDSUDAN_MONGODB_URI, env.BUILDSUDAN_DB_NAME);
    } else {
      startBuildSudanConnection(integration.connect, env.BUILDSUDAN_MONGODB_URI, env.BUILDSUDAN_DB_NAME);
    }
    return router;
  } catch (error) {
    console.error('BuildSudan setup failed; check the dedicated configuration');
    if (waitForConnection) throw new Error('BuildSudan setup failed');
    return unavailableRouter(env, 'BuildSudan setup failed');
  }
}

module.exports = { createBuildSudanRouter, configError, startBuildSudanConnection };

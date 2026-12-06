const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const {
  createInitializationGate,
  createRuntimeInitializer,
  createApp,
  initializeDatabases
} = require('../app');
const {
  createLambdaHandler,
  createLambdaRuntimeInitializer,
  verifyLambdaSeedPrerequisite
} = require('../lambda');

function testApp() {
  const app = express();
  app.use(express.json());
  app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));
  app.post('/echo', (req, res) => res.json({ body: req.body, tags: req.query.tag }));
  app.get('/binary', (req, res) => {
    res.type('application/octet-stream').send(Buffer.from([0, 1, 127, 128, 255]));
  });
  app.get('/headers', (req, res) => {
    res.append('Set-Cookie', ['session=abc; HttpOnly; Path=/', 'theme=dark; Path=/']);
    res.set('X-Multiple', ['first', 'second']);
    res.json({ status: 'ok' });
  });
  app.get('/error', (req, res, next) => next(new Error('express route failure')));
  app.use((error, req, res, next) => res.status(500).json({ message: error.message }));
  return app;
}

test('Lambda handler routes API Gateway v1 and v2 events through Express', async () => {
  let appBuilds = 0;
  const handler = createLambdaHandler({
    initialize: async () => {},
    buildApp: async options => {
      assert.deepEqual(options, { waitForBuildSudanConnection: true });
      appBuilds += 1;
      return testApp();
    }
  });
  const context = {};

  const health = await handler({
    httpMethod: 'GET',
    path: '/health',
    requestContext: { identity: { sourceIp: '192.0.2.1' } }
  }, context);
  assert.equal(health.statusCode, 200);
  assert.deepEqual(JSON.parse(health.body), { status: 'ok' });
  assert.equal(context.callbackWaitsForEmptyEventLoop, false);

  const echo = await handler({
    version: '2.0',
    rawPath: '/echo',
    rawQueryString: 'tag=first&tag=second',
    headers: { 'content-type': 'application/json', host: 'example.test' },
    requestContext: {
      http: { method: 'POST', path: '/echo', protocol: 'HTTP/1.1', sourceIp: '192.0.2.2' }
    },
    body: JSON.stringify({ accepted: true }),
    isBase64Encoded: false
  });
  assert.equal(echo.statusCode, 200);
  assert.deepEqual(JSON.parse(echo.body), {
    body: { accepted: true },
    tags: ['first', 'second']
  });
  assert.equal(appBuilds, 1);
});

test('createApp forwards Lambda connection waiting to BuildSudan setup', async () => {
  const appPath = require.resolve('../app');
  const originalLoad = Module._load;
  let buildSudanOptions;
  Module._load = function(request, parent, isMain) {
    if (parent && parent.filename === appPath) {
      if (request === './lib/buildSudan') {
        return {
          createBuildSudanRouter: async (env, options) => {
            buildSudanOptions = options;
            return express.Router();
          }
        };
      }
      if (request.startsWith('./routes/') || request === './propertyManagement/routes') {
        return express.Router();
      }
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    await createApp({ waitForBuildSudanConnection: true, buildSudanEnv: {} });
  } finally {
    Module._load = originalLoad;
  }
  assert.deepEqual(buildSudanOptions, { waitForConnection: true });
});

test('Lambda adapter preserves binary responses, cookies, and multiple headers', async () => {
  const handler = createLambdaHandler({
    initialize: async () => {},
    buildApp: async () => testApp()
  });
  const v2 = {
    version: '2.0',
    headers: { host: 'example.test' },
    requestContext: {
      http: { method: 'GET', path: '/binary', protocol: 'HTTP/1.1', sourceIp: '192.0.2.2' }
    },
    rawPath: '/binary'
  };
  const binary = await handler(v2);
  assert.equal(binary.isBase64Encoded, true);
  assert.deepEqual(Buffer.from(binary.body, 'base64'), Buffer.from([0, 1, 127, 128, 255]));

  const headers = await handler({ ...v2, rawPath: '/headers' });
  assert.deepEqual(headers.cookies, ['session=abc; HttpOnly; Path=/', 'theme=dark; Path=/']);
  assert.equal(headers.headers['x-multiple'], 'first,second');

  const restHeaders = await handler({
    httpMethod: 'GET',
    path: '/headers',
    requestContext: { protocol: 'HTTP/1.1', identity: { sourceIp: '192.0.2.3' } }
  });
  assert.deepEqual(restHeaders.multiValueHeaders['set-cookie'], [
    'session=abc; HttpOnly; Path=/',
    'theme=dark; Path=/'
  ]);
  assert.deepEqual(restHeaders.multiValueHeaders['x-multiple'], ['first', 'second']);
});

test('Lambda handler propagates initialization failures and Express route errors', async () => {
  const initializationFailure = new Error('database initialization failed');
  const failingHandler = createLambdaHandler({
    initialize: async () => { throw initializationFailure; },
    buildApp: async () => testApp()
  });
  await assert.rejects(
    failingHandler({ version: '2.0', rawPath: '/health', requestContext: { http: { method: 'GET' } } }),
    error => error === initializationFailure
  );

  const handler = createLambdaHandler({
    initialize: async () => {},
    buildApp: async () => testApp()
  });
  const response = await handler({
    version: '2.0',
    rawPath: '/error',
    headers: { host: 'example.test' },
    requestContext: { http: { method: 'GET', path: '/error', sourceIp: '192.0.2.4' } }
  });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(JSON.parse(response.body), { message: 'express route failure' });
});

test('database initialization is shared and retried after rejection', async () => {
  let attempts = 0;
  const initializeOnce = createInitializationGate(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('test initialization failure');
  });

  const concurrent = await Promise.allSettled([initializeOnce(), initializeOnce()]);
  assert.equal(attempts, 1);
  assert.equal(concurrent[0].status, 'rejected');
  assert.equal(concurrent[1].status, 'rejected');

  await Promise.all([initializeOnce(), initializeOnce()]);
  assert.equal(attempts, 2);
  await initializeOnce();
  assert.equal(attempts, 2);
});

test('database initialization keeps named databases and empty-account seeding semantics', async () => {
  const calls = [];
  let seededAccounts;
  const db = {
    async connect(uri) { calls.push(['connect', uri]); },
    async createConnection(name, uri, options) { calls.push([name, uri, options.dbName]); }
  };
  const logger = { log() {} };
  await initializeDatabases({
    db,
    env: { MONGODB_URI_USERS: 'mongodb://local.test/users' },
    logger,
    getPropertyAccount: () => ({
      async countDocuments() { return 0; },
      async create(accounts) { seededAccounts = accounts; }
    })
  });

  assert.deepEqual(calls, [
    ['connect', 'mongodb://local.test/users'],
    ['resume', 'mongodb://local.test/users', 'resume'],
    ['carshop', 'mongodb://local.test/users', 'CarShop'],
    ['delivery', 'mongodb://local.test/users', 'Delivery'],
    ['groceries', 'mongodb://local.test/users', 'Groceries'],
    ['property-management', 'mongodb://local.test/users', 'PropertyManagement']
  ]);
  assert.equal(seededAccounts.length, 8);

  let seedAttempted = false;
  await initializeDatabases({
    db,
    env: { MONGODB_URI_USERS: 'mongodb://local.test/users' },
    logger,
    getPropertyAccount: () => ({
      async countDocuments() { return 1; },
      async create() { seedAttempted = true; }
    })
  });
  assert.equal(seedAttempted, false);
});

test('Lambda startup requires pre-seeded property accounts and a unique code index', async () => {
  const calls = [];
  const codes = ['1010', '1020', '2010', '2020', '2030', '4010', '4020', '5010'];
  const db = {
    async connect(uri) { calls.push(['connect', uri]); },
    async createConnection(name, uri, options) {
      calls.push(['connection', name, uri, options.dbName]);
      return {
        db: {
          collection(collectionName) {
            assert.equal(collectionName, 'accounts');
            return {
              async indexes() { return [{ key: { code: 1 }, unique: true }]; },
              find(query, options) {
                assert.deepEqual(query, { code: { $in: codes } });
                assert.deepEqual(options, { projection: { code: 1 } });
                return { async toArray() { return codes.map(code => ({ code })); } };
              }
            };
          }
        }
      };
    }
  };
  await verifyLambdaSeedPrerequisite({
    db,
    env: { MONGODB_URI_USERS: 'mongodb://local.test/users' }
  });
  assert.deepEqual(calls, [
    ['connect', 'mongodb://local.test/users'],
    ['connection', 'property-management', 'mongodb://local.test/users', 'PropertyManagement']
  ]);

  const missingPrerequisiteDb = {
    async connect() {},
    async createConnection() {
      return {
        db: {
          collection() {
            return {
              async indexes() { return [{ key: { code: 1 }, unique: true }]; },
              find() { return { async toArray() { return []; } }; }
            };
          }
        }
      };
    }
  };
  await assert.rejects(
    verifyLambdaSeedPrerequisite({
      db: missingPrerequisiteDb,
      env: { MONGODB_URI_USERS: 'mongodb://local.test/users' }
    }),
    /requires the property-management accounts to be seeded/
  );

  const missingIndexDb = {
    async connect() {},
    async createConnection() {
      return {
        db: {
          collection() {
            return {
              async indexes() { return [{ key: { _id: 1 }, unique: true }]; },
              find() { return { async toArray() { return codes.map(code => ({ code })); } }; }
            };
          }
        }
      };
    }
  };
  await assert.rejects(
    verifyLambdaSeedPrerequisite({
      db: missingIndexDb,
      env: { MONGODB_URI_USERS: 'mongodb://local.test/users' }
    }),
    /unique index on accounts.code/
  );

  for (const invalidIndex of [
    { key: { code: 1, tenant: 1 }, unique: true },
    { key: { code: 1 }, unique: true, partialFilterExpression: { active: true } },
    { key: { code: 1 }, unique: true, sparse: true }
  ]) {
    const invalidIndexDb = {
      async connect() {},
      async createConnection() {
        return {
          db: {
            collection() {
              return {
                async indexes() { return [invalidIndex]; },
                find() { return { async toArray() { return codes.map(code => ({ code })); } }; }
              };
            }
          }
        };
      }
    };
    await assert.rejects(
      verifyLambdaSeedPrerequisite({
        db: invalidIndexDb,
        env: { MONGODB_URI_USERS: 'mongodb://local.test/users' }
      }),
      /unique index on accounts.code/
    );
  }
});

test('Lambda runtime never seeds if accounts become empty after its prerequisite check', async () => {
  let accountsPresentAtCheck = true;
  let accountWrites = 0;
  let accountCountReads = 0;
  const initializeWithoutSeeding = createRuntimeInitializer({
    seedPropertyAccounts: false,
    db: {
      async connect() {},
      async createConnection() {}
    },
    env: { MONGODB_URI_USERS: 'mongodb://local.test/users' },
    logger: { log() {} },
    getPropertyAccount: () => ({
      async countDocuments() {
        accountCountReads += 1;
        return 0;
      },
      async create() { accountWrites += 1; }
    })
  });
  const initializeLambda = createLambdaRuntimeInitializer({
    verifyPrerequisite: async () => {
      assert.equal(accountsPresentAtCheck, true);
      accountsPresentAtCheck = false;
    },
    initialize: initializeWithoutSeeding
  });

  await initializeLambda();
  assert.equal(accountCountReads, 0);
  assert.equal(accountWrites, 0);
});

test('Lambda runtime sanitizes database failures and retries initialization', async (t) => {
  let prerequisiteCalls = 0;
  let initializationCalls = 0;
  const messages = [];
  const originalError = console.error;
  console.error = (...args) => messages.push(args.join(' '));
  t.after(() => { console.error = originalError; });
  const initializeLambda = createLambdaRuntimeInitializer({
    verifyPrerequisite: async () => {
      prerequisiteCalls += 1;
      if (prerequisiteCalls === 1) throw new Error('sensitive database details');
    },
    initialize: async () => {
      initializationCalls += 1;
      if (initializationCalls === 1) throw new Error('sensitive database details');
    }
  });
  await assert.rejects(initializeLambda(), { message: 'Lambda property account prerequisite check failed' });
  await assert.rejects(initializeLambda(), { message: 'Lambda database initialization failed' });
  await initializeLambda();
  assert.equal(prerequisiteCalls, 3);
  assert.equal(initializationCalls, 2);
  assert.deepEqual(messages, [
    'Lambda property account prerequisite check failed',
    'Lambda database initialization failed'
  ]);
});

test('Lambda runtime defaults to the no-seeding initializer', async () => {
  const appPath = require.resolve('../app');
  const lambdaPath = require.resolve('../lambda');
  const appModule = require(appPath);
  const originalNoSeed = appModule.initializeRuntimeWithoutSeeding;
  const originalSeed = appModule.initializeRuntime;
  const cachedLambda = require.cache[lambdaPath];
  let noSeedCalls = 0;
  let seedCalls = 0;

  appModule.initializeRuntimeWithoutSeeding = async () => { noSeedCalls += 1; };
  appModule.initializeRuntime = async () => { seedCalls += 1; };
  delete require.cache[lambdaPath];
  try {
    const { createLambdaRuntimeInitializer: createInitializer } = require(lambdaPath);
    await createInitializer({ verifyPrerequisite: async () => {} })();
  } finally {
    appModule.initializeRuntimeWithoutSeeding = originalNoSeed;
    appModule.initializeRuntime = originalSeed;
    delete require.cache[lambdaPath];
    if (cachedLambda) require.cache[lambdaPath] = cachedLambda;
  }
  assert.equal(noSeedCalls, 1);
  assert.equal(seedCalls, 0);
});

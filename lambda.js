const serverlessExpress = require('@codegenie/serverless-express');
const {
  createApp,
  initializeRuntimeWithoutSeeding,
  createInitializationGate
} = require('./app');
const DB = require('./lib/db');

const REQUIRED_PROPERTY_ACCOUNT_CODES = [
  '1010', '1020', '2010', '2020', '2030', '4010', '4020', '5010'
];

class LambdaPrerequisiteError extends Error {}

async function verifyLambdaSeedPrerequisite({
  db = DB,
  env = process.env
} = {}) {
  const uri = env.MONGODB_URI_USERS || env.MONGODB_URI;
  await db.connect(uri);
  const connection = await db.createConnection('property-management', uri, {
    dbName: env.MONGODB_DB_PROPERTY_MANAGEMENT || 'PropertyManagement'
  });
  const accounts = connection.db.collection('accounts');
  const indexes = await accounts.indexes();
  const hasUniqueCodeIndex = indexes.some(index => {
    const key = index.key;
    return index.unique === true &&
      key &&
      Object.keys(key).length === 1 &&
      key.code === 1 &&
      !index.sparse &&
      !Object.prototype.hasOwnProperty.call(index, 'partialFilterExpression');
  });
  const existingCodes = new Set((await accounts.find(
    { code: { $in: REQUIRED_PROPERTY_ACCOUNT_CODES } },
    { projection: { code: 1 } }
  ).toArray()).map(account => account.code));
  const missingCodes = REQUIRED_PROPERTY_ACCOUNT_CODES.filter(code => !existingCodes.has(code));

  if (!hasUniqueCodeIndex || missingCodes.length) {
    throw new LambdaPrerequisiteError(
      'Lambda requires the property-management accounts to be seeded and a unique index on accounts.code before startup'
    );
  }
}

function createLambdaRuntimeInitializer({
  verifyPrerequisite = verifyLambdaSeedPrerequisite,
  initialize = initializeRuntimeWithoutSeeding
} = {}) {
  return createInitializationGate(async () => {
    try {
      await verifyPrerequisite();
    } catch (error) {
      console.error('Lambda property account prerequisite check failed');
      if (error instanceof LambdaPrerequisiteError) throw error;
      throw new Error('Lambda property account prerequisite check failed');
    }
    try {
      await initialize();
    } catch (error) {
      console.error('Lambda database initialization failed');
      throw new Error('Lambda database initialization failed');
    }
  });
}

const initializeLambdaRuntime = createLambdaRuntimeInitializer();

function createLambdaHandler({
  initialize = initializeLambdaRuntime,
  buildApp = options => createApp(options),
  adapt = options => serverlessExpress({
    ...options,
    respondWithErrors: false,
    binarySettings: {
      contentTypes: [
        'application/octet-stream',
        'application/pdf',
        'application/zip',
        'image/*',
        'audio/*',
        'video/*'
      ]
    }
  })
} = {}) {
  let appPromise;
  let handlerPromise;

  return async function handler(event, context = {}) {
    context.callbackWaitsForEmptyEventLoop = false;
    await initialize();
    if (!appPromise) {
      appPromise = Promise.resolve().then(() => buildApp({ waitForBuildSudanConnection: true })).catch(error => {
        appPromise = undefined;
        throw error;
      });
    }
    if (!handlerPromise) {
      handlerPromise = appPromise.then(app => adapt({ app })).catch(error => {
        appPromise = undefined;
        handlerPromise = undefined;
        throw error;
      });
    }
    return (await handlerPromise)(event, context);
  };
}

exports.handler = createLambdaHandler();
exports.createLambdaHandler = createLambdaHandler;
exports.verifyLambdaSeedPrerequisite = verifyLambdaSeedPrerequisite;
exports.createLambdaRuntimeInitializer = createLambdaRuntimeInitializer;

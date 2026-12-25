require('dotenv').config();
var createError = require('http-errors');
var express = require('express');
const cors = require('cors');
var cookieParser = require('cookie-parser');
const logger = require('morgan');
const DB = require('./lib/db');

async function createApp(options = {}) {
  var path = require('path');
  var app = express();
  app.set('trust proxy', 1);

  // view engine setup
  app.set('views', path.join(__dirname, 'views'));
  app.set('view engine', 'jade');

  app.use(logger('dev'));
  // BuildSudan has its own CORS and 10 MB JSON policy; mount before host parsers.
  const buildSudanRouter = options.buildSudanRouter || await require('./lib/buildSudan')
    .createBuildSudanRouter(options.buildSudanEnv || process.env, {
      waitForConnection: options.waitForBuildSudanConnection === true
    });
  app.use('/buildsudan/api', buildSudanRouter);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use(cookieParser());
  app.use(express.static(path.join(__dirname, 'public')));
  app.use(cors());

  app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', service: 'awsNodeJsExpressBackend' });
  });

  // require routers after DB is set up so models can read connections

  const authorizeRouter = require('./routes/auth');
  const usersRouter = require('./routes/users');
  const educationRouter = require('./routes/education');
  const experienceRouter = require('./routes/experience');
  const projectRouter = require('./routes/project');
  const mainMainRouter = require('./routes/mainMain');
  var indexRouter = require('./routes/index');
  const autoRouter = require('./routes/auto');
  const groceriesRouter = require('./routes/groceries');
  const clientBriefsRouter = require('./routes/clientBriefs');
  const clientProjectsRouter = require('./routes/clientProjects');
  const adminUsersRouter = require('./routes/adminUsers');
  const adminClientProjectsRouter = require('./routes/adminClientProjects');
  const safetyRouter = require('./routes/safety');
  const propertyMessagesRouter = require('./routes/propertyMessages');
  const propertyManagementRouter = require('./propertyManagement/routes');

  app.use('/', authorizeRouter);
  app.use('/users', usersRouter);
  app.use('/education', educationRouter);
  app.use('/experience', experienceRouter);
  app.use('/projects', projectRouter);
  app.use('/mainMain', mainMainRouter);
  app.use('/auto',autoRouter)
  app.use('/groceries', groceriesRouter);
  app.use('/client-briefs', clientBriefsRouter);
  app.use('/client-projects', clientProjectsRouter);
  app.use('/admin/users', adminUsersRouter);
  app.use('/admin/client-projects', adminClientProjectsRouter);
  app.use('/safety', safetyRouter);
  app.use('/property-messaging', propertyMessagesRouter);
  app.use('/property-management/api', propertyManagementRouter);

  // error handler
  app.use(function (err, req, res, next) {
    // render the error page
    // res.status(err.status || 500);
    res.json({ status: 'error', data: err });
  });

  return app;
}

async function initializeDatabases({
  db = DB,
  env = process.env,
  logger = console,
  seedPropertyAccounts = true,
  getPropertyAccount = () => require('./propertyManagement/models/Account')
} = {}) {
  const usersUri = env.MONGODB_URI_USERS || env.MONGODB_URI;

  logger.log('Connecting to default (users) MongoDB...');
  await db.connect(usersUri);
  logger.log('Connected to users DB');

  logger.log('Creating named connections for resume, carshop and delivery...');
  await db.createConnection('resume', usersUri, { dbName: env.MONGODB_DB_RESUME || 'resume' });
  await db.createConnection('carshop', usersUri, { dbName: env.MONGODB_DB_CARSHOP || 'CarShop' });
  await db.createConnection('delivery', usersUri, { dbName: env.MONGODB_DB_DELIVERY || 'Delivery' });
  await db.createConnection('groceries', usersUri, { dbName: env.MONGODB_DB_GROCERIES || 'Groceries' });
  await db.createConnection('property-management', usersUri, {
    dbName: env.MONGODB_DB_PROPERTY_MANAGEMENT || 'PropertyManagement'
  });
  const PropertyAccount = getPropertyAccount();
  if (seedPropertyAccounts && (await PropertyAccount.countDocuments()) === 0) {
    await PropertyAccount.create([
      { code: '1010', name: 'Cash', type: 'asset', is_system: true },
      { code: '1020', name: 'Bank', type: 'asset', is_system: true },
      { code: '2010', name: 'Owner payable', type: 'liability', is_system: true },
      { code: '2020', name: 'Security deposits', type: 'liability', is_system: true },
      { code: '2030', name: 'VAT payable', type: 'liability', is_system: true },
      { code: '4010', name: 'Commission revenue', type: 'revenue', is_system: true },
      { code: '4020', name: 'Brokerage revenue', type: 'revenue', is_system: true },
      { code: '5010', name: 'Maintenance expenses', type: 'expense', is_system: true }
    ]);
  }
  logger.log('All DB connections are ready');
}

function createInitializationGate(initialize) {
  let initialization;
  return function initializeOnce() {
    if (!initialization) {
      initialization = Promise.resolve().then(initialize).catch(error => {
        initialization = undefined;
        throw error;
      });
    }
    return initialization;
  };
}

function createRuntimeInitializer(options = {}) {
  return createInitializationGate(() => initializeDatabases(options));
}

const initializeRuntime = createRuntimeInitializer();
const initializeRuntimeWithoutSeeding = createRuntimeInitializer({ seedPropertyAccounts: false });

async function start() {
  try {
    await initializeRuntime();
  } catch (err) {
    // Avoid printing connection errors, which may contain the MongoDB URI.
    console.error('Failed to connect to MongoDB');
    process.exit(1);
    return;
  }

  const app = await createApp();
  app.listen(process.env.PORT || 3000, () => {
    console.log('Server listening on port', process.env.PORT || 3000);
  });
}

module.exports = {
  createApp,
  start,
  initializeDatabases,
  initializeRuntime,
  initializeRuntimeWithoutSeeding,
  createInitializationGate,
  createRuntimeInitializer
};

if (require.main === module) start();

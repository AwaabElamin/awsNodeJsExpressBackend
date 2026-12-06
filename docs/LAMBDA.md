# AWS Lambda runtime adapter

The Lambda entry point is `lambda.handler`. It uses
`@codegenie/serverless-express` for API Gateway HTTP API payload format 2.0 and
REST API payload format 1.0 events. The adapter handles Node request/response
semantics, streams, cookies, multiple headers, and binary response encoding;
it does not open an HTTP listener. The existing `npm start` / `node app.js`
path still initializes MongoDB and serves HTTP on `PORT` (default `3000`).

Concurrent first invocations in one execution environment share database
initialization, and a rejected initialization can be retried by a later
invocation. Database connection failures are reported without driver details,
which can contain connection credentials. Before sending traffic to Lambda, seed the eight system property
accounts in the `PropertyManagement` database using the existing App Runner
startup behavior (or an equivalent controlled migration), and ensure
`accounts` has a non-sparse, non-partial unique index whose only key is
`{ code: 1 }`. Lambda checks this prerequisite before initialization and uses
a no-seeding initialization mode, so it will not seed accounts even if the
collection becomes empty after the check. This avoids concurrent seed writes
across cold starts. App Runner's existing empty-collection seed behavior is
unchanged.

Configure Lambda with the same application environment variables required by
the backend, including `MONGODB_URI_USERS` (or `MONGODB_URI`). Use a supported
Node.js 22.x Lambda runtime and configure the API Gateway integration to pass
its native v1 or v2 event. For binary responses, configure the API Gateway
integration's binary media types as required by that API type. This adapter
does not provision AWS resources or change the required network access from
Lambda to MongoDB.

## Local checks

The focused tests exercise API Gateway v1/v2 event conversion through the
maintained adapter and real Express routing, including binary responses,
cookies, multiple headers, and error propagation. They also verify
initialization caching/retry, account seed prerequisites, and unchanged App
Runner seeding semantics. Tests use an in-memory Express app and stub database
dependencies; they do not connect to MongoDB or AWS:

```powershell
node --test tests\lambdaRuntime.test.js
```

For a manual invocation, run the handler only with an isolated local MongoDB
database and test-only credentials. Do not use production connection settings
for local smoke tests.

# awsNodeJsExpressBackend (refactor)

Quick notes to run and develop locally after the refactor:

1. Copy `.env.example` to `.env` and set real connection strings and secrets.

2. Install dependencies:

```bash
npm install
```

3. Run in development mode (auto-reload):

```bash
npm run dev
```

4. Run production/start:

```bash
npm start
```

The container exposes port `3000` and provides `GET /health` for ECS health checks.

## Personal account deletion

`DELETE /users/account` requires a primary Awaaab bearer session, the current
password and `{ "confirmation": "DELETE", "password": "..." }`. It never accepts
a target account ID from the caller and does not allow deleting an Admin account.

The account is locked before media cleanup. Primary profile data, owned
Auto/Groceries listings and the user's authored marketplace messages, including
property conversation messages, are removed
from active storage; other participants' messages are preserved. Shared client
projects/briefs and potentially linked property accounts are retained for review,
not deleted based on an email match. The response is
`{ status: 'success', data: { deleted: true, reviewId } }` only after the database
transaction completes. A minimal deletion/security record prevents legacy
email-only sessions being reused after same-email registration.

`GET /users/account-deletion-reviews` is Admin-only and lists pending references
for manual shared-record review. The frontend exposes this queue at
`/admin/account-deletion-reviews`. Retention decisions and independent accounts
still need review; an empty personal profile is not proof that every business
record or backup was erased.

Deployment requires MongoDB transaction support with the named connections on
the shared MongoDB client, `AUTOHUB_S3_BUCKET`, and permissions to list/delete
objects under the exact `autohub/<account-id>/` prefix. S3/object versions and
provider database backups are not erased by this endpoint. Do not promise
immediate backup deletion. A cleanup failure returns an explicit error and leaves
the account locked for retry with the same session/password or support assistance.
No live customer deletion is part of local validation.

An opt-in integration test creates disposable accounts/listings/conversations and
S3 objects, checks real transaction cleanup and shared-record retention, then
removes only those temporary records. With an explicitly configured test
environment, run `ACCOUNT_DELETION_DB_TEST=1 node --test tests/accountDeletionPersistence.test.js`
(set the variable with `$env:ACCOUNT_DELETION_DB_TEST='1'` in PowerShell).
Never substitute customer accounts for its generated fixtures.

## BuildSudan staged client authentication

Successful `POST /buildsudan/api/settings/public/login` responses include an
eight-hour client `token` in addition to the existing `data` object.
`GET /buildsudan/api/requests/client` and `POST /buildsudan/api/requests/client`
require that token as `Authorization: Bearer <token>` and use the authenticated
account's username, ignoring any username supplied by the caller. The same
routes are available under `/buildsudan/api/applications/client`.
`PUT /buildsudan/api/settings/client/profile` also requires the client token
and updates only that account.

This is an additive migration step: existing clients still use the legacy
unauthenticated request and profile routes, which remain accessible for
compatibility and must not be treated as private. Set
`BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS=false` only after all clients have
migrated; this disables those legacy routes and returns HTTP 410. No client has
been deployed with the new routes.
Historical attachments and engineer photos remain embedded in records, and
uploads and large list responses are not yet compatible with Lambda's
synchronous payload limits.

Engineer assessment submissions may append `?response=summary` to return only
submission time, engineer name and registration number in `data`, rather than
echoing all photos. Submissions without the parameter retain the original
response. This reduces the response size only; it does not reduce the request
payload or existing list responses.
Client, admin and engineer list endpoints may append `?response=compact` (or
`?response=summary`) to remove embedded `dataUrl` values from historical
attachments and assessment photos while preserving filenames, content types,
storage keys and assessment metadata. Existing list responses remain unchanged
without the parameter for compatibility.

An experimental, disabled-by-default
`POST /buildsudan/api/requests/client/attachment-uploads` endpoint issues a
five-minute S3 POST policy for an authenticated client. It accepts a JSON
`contentType` (JPEG, PNG, WebP or PDF) and numeric byte `size` (1 to 2 MiB).
The returned `data` contains the staging `key`, `expiresIn` and `upload` with a
URL and form fields. S3 enforces the declared exact size, content type,
attachment disposition and AES256 encryption through the signed policy.
Content type is supplied by the client and is not file-content validation.
Policy issuance is limited per account per server process, not globally.

Authenticated client request creation can submit the three supported document
fields as `{ fileName, contentType, size, stagedKey }`. The backend checks that
the staged object belongs to the client, validates its metadata and copies it
to `buildsudan/documents/<client-id>/` before saving the request. Partial copies
are cleaned up on promotion failure; if the database save fails, copied objects
are retained because the write outcome may be uncertain. Reconcile such
orphans before enabling. `GET /requests/{client|admin|engineer}/
:id/attachments/:name` issues a short-lived download URL only to the client
owner, an admin, or an assigned engineer respectively. Existing inline
documents continue to work through the legacy routes.

Do not enable `BUILDSUDAN_CLIENT_UPLOADS_ENABLED` yet: real S3, browser and
device flows have not been verified, staging cleanup is not configured, and
legacy clients still use the old routes. Before enabling, configure
`BUILDSUDAN_UPLOAD_BUCKET` as a private bucket with browser POST CORS,
least-privilege access to `buildsudan/staging/*` and
`buildsudan/documents/*`, and lifecycle expiry for abandoned staging objects.
Retain durable documents and arrange cleanup for orphaned durable objects.
A presigned policy can be reused until it expires. No bucket, CORS, IAM or
lifecycle configuration is created by this code.

## AutoHub vehicle location

Creating or editing a vehicle requires `country` and `state` (state, region, or
emirate), each a non-blank string up to 100 characters. Both are returned in public
and owner listings. Existing listings without a location must supply one on edit.
Sample locations are demonstration data, not verified vehicle locations.
Listing titles/descriptions no longer display the word "Sample". The sample
seeders retain their filenames but recognize the existing unlabeled listings
without duplicating them. Removing the label does not verify availability.

## Stored marketplace chat

AutoHub and Groceries use two-way in-app chat, not Gmail or SMTP replies.
Messages are persisted by the backend in the configured Awaaab MongoDB cluster:
AutoHub uses its existing `CarShop` message collection and Groceries its
`Groceries` message collection. They are not stored only in the browser.

Registered accounts (Visitors and Clients) can return to **My account** at
`/user` to list, read, and reply to their own AutoHub and Groceries conversations.
Sellers reply in the corresponding workspace inbox. Both interfaces poll for
updates and show unread counts. New messages accept 1-2000 trimmed characters;
write routes are rate-limited and updates are scoped to the authenticated
participant. There are no automatic emails or Gmail compose actions.

For each platform prefix (`/auto`, `/groceries`):
- `POST /conversations` starts a chat with the listing's verified seller.
- `GET /conversations` lists the signed-in account's visitor-side conversations.
- `GET /conversations/:id` reads and clears the visitor unread count.
- `POST /conversations/:id/messages` appends a visitor message.
- `GET /messages/inbox` and `GET /messages/inbox/:id` serve the seller inbox.
- `POST /messages/inbox/:id/reply` appends a seller message.

AutoHub access no longer depends on a browser-session guest token: new chats are
linked to the visitor account ID; older chats without that ID can be recovered
using the authenticated account's immutable email. Other accounts cannot read,
mark as read, or append messages. Historical email-only entries remain excluded
from visitor threads. Existing chat records are preserved.

Run the targeted Node tests normally. To additionally verify real MongoDB
persistence, set `CHAT_DB_TEST=1` and run
`node --test tests/storedChatPersistence.test.js`. This opt-in test creates only
temporary conversations with random participant IDs and deletes those exact
records in `finally`; it never changes users, listings, or existing chats.
Account verification and password-reset emails still use SMTP.

Property conversations are separate from one-way public property inquiries and
legacy property-office messages. `POST /property-messaging/conversations` accepts
`propertyId` and `message` for a visible vacant listing. The same visitor and
inbox paths listed above are available under `/property-messaging`; the inbox is
restricted to the assigned company Admin. They require a primary Awaaab session,
and sending requires content-policy acceptance and the existing rate limits.
The visitor's registered name and email are shared with the admin. Participants
can report or block through `/safety/property`; blocking applies to the account
pair across marketplaces. Company admins review reports through the existing
safety dashboard. Property conversations live in the default users database and
use MongoDB transactions; property listings remain in the property database.

The recipient is the active, verified primary Admin with username `admin` set up
by `npm run setup:admin`; no property owner is selected. Conversations remain
bound to that account's ID. Preserve that account when changing credentials:
replacing or demoting it does not automatically transfer historical threads or
blocks, and messaging pauses rather than choosing another account. An explicit,
safety-reviewed transfer procedure is required before replacing that account.
When a visitor deletes their account, their authored property messages and
contact details are redacted and the visitor ID is cleared, preventing replies.
Production database transactions and operational moderation remain unverified.
The opt-in `tests/propertyMessagingPersistence.test.js` runs the conversation,
moderation and deletion transactions against a disposable local MongoDB replica
set; it rejects non-loopback or differently named test databases and does not
contact S3. Production moderation operations still require verification.

## Visitors and Client workspaces

Public registration creates the `Visitors` role. Verified Visitors can sign in
and send vehicle inquiries without becoming Clients. Inquiry sender name/email
come from the authenticated account, not request input. Chat history is accessible
after signing in again, without a saved browser token.

Visitors and Clients can edit their own first name, last name, phone, and profile
photo from **Edit profile**. Email is read-only in the form; the profile API
explicitly rejects requests containing an email change and allowlists editable
fields, so profile updates cannot change role or another account.

`POST /users/workspace` upgrades the authenticated verified Visitor to Client
when they explicitly choose **Create workspace**. Platform enrollment rejects
Visitors until then. Existing Clients/Admins and legacy accounts are preserved;
admin-created Clients remain Clients. The portal heading uses the account name
followed by `WorkShop`. No existing account roles are migrated automatically.

## Isolated profile testing

These commands run the profile editor against a local-only MongoDB volume. The local backend launcher refuses MongoDB URIs that are not `127.0.0.1:27018/awaab_local_users`; it does not load the production `.env`, SMTP is disabled, and photo uploads are disabled so no AWS bucket is touched.

1. Start the dedicated MongoDB container from this directory:

```bash
docker compose -f docker-compose.local.yml up -d
```

2. Seed the local test client and start the backend in separate terminals:

```bash
npm run seed:local-profile
npm run start:local
```

The local API listens on `http://127.0.0.1:3001`. The ignored `.env.local` is created for this workspace from `.env.local.example`; its test account is `profile-test@example.invalid` with password `LocalTest26!`.

3. In `ReactFrontAwaaabLLC`, `.env.development.local` points to the local API. From that directory, start Vite with:

```bash
node ./node_modules/vite/bin/vite.js . --config ./vite.config.ts --host 127.0.0.1 --port 5173
```

Open `http://127.0.0.1:5173/user` and sign in with the local test account to edit the profile. Do not change the local frontend API URL to production for this test.

The local Mongo data is stored in the Docker volume `awsnodejsexpressbackend_awaab_profile_local_mongo`. Stop the backend with Ctrl+C; stop Mongo with `docker compose -f docker-compose.local.yml down` (this preserves the volume). Profile-photo upload intentionally returns HTTP 501 in local mode.

What changed
- Centralized MongoDB connection in `lib/db.js` and established the connection during server startup in `bin/www`.
- Removed per-method `mongoose.connect()` calls in `models/users.js` and adjusted controllers to assume an active DB connection.
- Moved JWT secret and expiry to environment variables (`JWT_SECRET`, `JWT_EXPIRES_IN`). See `.env.example`.
- Registration now creates a pending user, sends an expiring email confirmation link, and blocks new-user login until verification.
- Configure SMTP and `FRONTEND_URL` in `.env` for email confirmation delivery.
- `app.js` now exports the express app; `bin/www` starts the server.

## Groceries

- Public products are available at `GET /groceries/products/viewAll`. Product
  creation/editing requires Country and State/Region (1-100 characters each),
  and the marketplace displays and searches both fields.
- Verified registered accounts, including `Visitors`, may submit an inquiry with
  `POST /groceries/conversations` (`productId`, `message`, maximum 2000 characters).
  Sender name/email and seller ownership are resolved server-side. Anonymous
  submissions are rejected; the existing conversation-start rate limiter applies.
- Grocery-enabled Clients/Admins read their own inquiries at
  `GET /groceries/messages/inbox` and `GET /groceries/messages/inbox/:id`.
  Replies use the shared **Send message** form and are stored in the conversation.
  Visitors reopen and reply from My account; see Stored marketplace chat above.
- `Visitors` must explicitly create their Client workspace in My portal before
  enabling a grocery shop. The shop heading uses their name plus `WorkShop`.
- Grocery data uses `MONGODB_DB_GROCERIES` (default `Groceries`) on the shared
  configured MongoDB connection. The loopback-only seller lookup on port 3002
  also supports `/groceries/seller-details` for older local clients. Grocery
  public listings now include `sellerName` and `sellerEmail` from the actual
  verified grocery seller profile, with owner-ID matching and legacy email
  fallback. Owner IDs and raw stored listing emails remain excluded. The grocery
  frontend no longer depends on the loopback lookup, including production builds.
- `node scripts/seedSampleGroceries.js --email=<existing verified Client email>`
  previews twelve sample products. Add `--apply` to transactionally insert missing
  samples and enable that seller's grocery membership. It is rerunnable and
  never reassigns or overwrites other products. Hashim now has twelve products:
  the initial chips and beef, plus apples, bananas, oranges, tomatoes, carrots,
  milk, eggs, bread, rice, and coffee. Each has a Saudi Arabia or UAE location.
  Visible titles do not include a Sample label.
- Local testing uses the frontend on port 5173 and updated backend on port 3001
  against the real database. Application changes have not been publicly deployed.
  Registration confirmation still requires configured SMTP.

## Client projects and legacy project briefs

- Client project requests come from the signed-in Client workspace (`/client-projects`); the anonymous `POST /client-briefs` endpoint and the public `project-brief.html` form were retired.
- `GET /client-projects/options` is public and returns the option vocabularies (project types, budget ranges, timeline flexibility, integrations, statuses, priorities).
- `/client-projects` otherwise requires a valid account token **and** the `Client` role (`middleware/requireClient.js`); Visitors receive `403 CLIENT_ROLE_REQUIRED` until they create a workspace.
  - `GET /client-projects` lists the caller's projects (summaries with request counts, including `needsInfoCount`).
  - `POST /client-projects` creates a project profile from the **guided, choice-first intake organised by SDLC phase**. Nearly every field is a closed choice from `lib/clientProjectOptions.js`; free text is limited to short capped fields (`name`, `country`, `city`, "Other" names ≤ 80 chars, per-feature `notes` ≤ 200, `notes` ≤ 500) which are checked with a readable-text heuristic (Latin gibberish → `400`; Arabic not judged).
    - *1 Planning*: `type`, `industry` (+`industryOther`), `businessSize`, `country` from `COUNTRIES` (+`countryOther`), `primaryGoal` (+`primaryGoalOther`), `secondaryGoals[]` (≤2, must differ from the primary goal), `painPoints[]` (top 3), `successMeasures[]` (top 3), `budgetRange`, `targetDate`, `timelineFlexibility`, `decisionMakerRole`, `decisionMakerName` (auto-filled from the account when the role is "Me"; otherwise ≥2 words), `contactMethod`, `contactPhone` (7–15 digits; required unless Email).
    - *2 Requirements*: `userRoles[{role, roleOther, count, capabilities[]}]` (≥1, no duplicate role types; capabilities must be in `CAPABILITIES_BY_ROLE[role]` and ≤6), `features[{key, customTitle, priority must|should|could, details[]}]` (≥1; `key` must exist in `FEATURE_CATALOGUE`, be allowed for the project `type`, and answer the catalogue's `detailQuestion` when it has one), `devices[]` (must be in `DEVICES_BY_TYPE[type]`), `languages[]` (≤3 from `LANGUAGES`), `accessibility`. Cross-field: every capability must be backed by a chosen feature (`CAPABILITY_REQUIRES_FEATURE`), every integration by a feature that uses it (`INTEGRATION_REQUIRES_FEATURE`), the primary goal by a delivering feature (`GOAL_REQUIRES_FEATURE`), customer-facing features need a customer role and back-office features a staff/manager/admin role, ≥4 features cannot all be "must", detail answers respect each question's `maxDetails` and `EXCLUSIVE_DETAILS` ("Not sure"/"All of these"), and the Must/Should scope points (`FEATURE_WEIGHTS`) must fit `BUDGET_SCOPE_LIMITS[budgetRange]` unless the range is "Need guidance"/"Prefer to discuss". An "Other" feature whose name matches a catalogue label is mapped to that feature. `targetDate`, when given, must be at least `MIN_LEAD_DAYS` (14) days ahead.
    - *3 Design*: `designStyle`, `references[{url, likes[]}]` (≤3, valid URLs), `assets{logo,text,photos,domain,hosting,brandColors}` each `have|need|not_sure`.
    - *4 Development*: `existingWebsite` (+`existingWebsiteUrl` when not "No website yet"), `existingSystems[]` ("None" is exclusive; +`existingSystemsOther`), `dataMigration` (cannot be "Yes" with no systems and no website), `hostingPreference`, `contentProvider`, `integrations[]` (≤4).
    - *5 Testing*: `uatTesters[]` ("Awaaab LLC only" is exclusive; "My staff" is rejected when `businessSize` is "Just me"), `testData`, `acceptanceMethod`. *6 Deployment*: `launchApproach`, `trainingNeeds`. *7 Maintenance*: `contentMaintainer`, `supportLevel`, `updateFrequency`, optional `notes`.
  - `GET /client-projects/:id` returns one owned project; `PATCH /client-projects/:id` lets the owner revise it **only while status is `requested` or `needs_info`** (same validation; resets status to `requested`, clears `clientMessage`, and removes legacy free-text answers; otherwise `409 PROJECT_LOCKED`).
  - `POST /client-projects/:id/requests` adds a feature request: `kind` (from `REQUEST_KINDS`), `relatedFeature` (one of the project's feature titles or "General…"), `userRole` (one of the project's roles or "All users"), `summary` (≤200 chars, ≥6 words, readable), `outcomes[]` (+`outcomesOther`), optional `example` (≤300), `priority`, `targetDate`, `budgetRange`. `PATCH /client-projects/:id/requests/:requestId` revises it under the same status rule (`409 REQUEST_LOCKED`).
  - Client responses never include `adminNotes`; they do include `clientMessage` (Admin's questions). Legacy free-text fields from earlier projects are retained read-only.
- `/admin/client-projects` requires Admin: `GET /` (optional `?ownerId=`/`?status=`), `GET /:id` (includes the owner account summary), `PATCH /:id` and `PATCH /:id/requests/:requestId` accept `status`, `adminNotes` (internal) and `clientMessage` (shown to the client). Setting `status: 'needs_info'` requires a `clientMessage`. `POST /:id/plan` regenerates the automatic plan (version +1). Project statuses: `requested`, `needs_info`, `reviewing`, `proposal_sent`, `active`, `on_hold`, `completed`, `declined`. Request statuses: `requested`, `needs_info`, `reviewing`, `approved`, `in_progress`, `completed`, `declined`.

### Automatic plan (`lib/projectPlanner.js`)

Every structured project gets a proposal the moment it is created or revised — no admin step. `buildPlan(project)`:
- resolves "Not sure"/over-ticked detail answers to defaults and records each as an **assumption** (e.g. sign-in → email + password; notifications → email + WhatsApp);
- adds the feature the primary goal needs when missing (e.g. a catalogue for "Sell products online") and infers a customer / staff **role** from the features;
- splits features into **phases** that fit `BUDGET_SCOPE_LIMITS[budgetRange]` (goal-delivering and must-have first), with indicative working days (`DAYS_PER_POINT`, `BASE_DAYS`) and a check against the target date;
- generates **micro tasks** per feature (design / build / test, from `FEATURE_TASKS`) and project-wide SDLC tasks (planning, design, development, testing, deployment, maintenance) derived from the client's answers;
- offers the client **one-click decisions**: `accept_phase1`, `full_scope` (raises the budget range and regenerates), `discuss`.

The plan is stored on the project (`plan`, `planDecision`). `POST /client-projects/:id/plan/decision { choice }` records the client's choice; accepting moves the project to `reviewing`. Legacy free-text projects return no plan (`422` on regenerate) until revised.

### Admin confirmation and requirements analysis (`lib/requirementsAnalysis.js`)

When the plan can go forward, Admin calls `POST /admin/client-projects/:id/plan/confirm`. The project moves to `proposal_sent`, `planConfirmed { at, by, planVersion }` is recorded, and `buildAnalysis(project, plan)` stores an SRS-style **requirements analysis** on the project (`analysis`): purpose & scope (in/out of Phase 1, constraints), stakeholders and user stories (from role capabilities), functional requirements per Phase 1 feature with acceptance criteria (`FEATURE_REQUIREMENTS` + the planner's test tasks), non-functional requirements (localisation/RTL, responsiveness, accessibility, performance, security, hosting, browsers, content ownership), data entities and integrations, design direction and asset status, delivery milestones derived from the plan timeline, risks with mitigations, the planner's assumptions, and open questions for the kickoff call. Regenerating the plan clears the confirmation; confirming again produces a new analysis. Clients see the analysis read-only once confirmed.
- `GET /admin/users/:id` now also returns `projects` (summaries) for the account.
- `GET /client-briefs` (Admin) lists legacy public briefs; `POST /client-briefs/:id/convert` (Admin, optional `ownerId`) creates a project profile from a brief, mapping the stored label-keyed answers onto project fields with lenient validation. Because legacy briefs lack the structured fields, the new project is created with `status: 'needs_info'` and a `clientMessage` asking the client to complete the form. The owner is the `ownerId` account or the Client whose email matches the brief; otherwise `422 CLIENT_ACCOUNT_REQUIRED`. The brief is marked `status: 'converted'` with `projectId`.
- `/admin/users` requires the same Admin authorization for account listing, Client creation, Client profile updates, and Client deletion. Responses never include password hashes or verification tokens.
- Account listing includes the Admin record for visibility; the API only permits CRUD on `Client` records. Client creation requires email verification; roles, emails, and passwords cannot be changed through profile editing.
- Admin account oversight (Clients and Visitors only; never the Admin record):
  - `GET /admin/users/:id` returns the account, its AutoHub cars and grocery products, and a summary of every AutoHub/Groceries conversation it takes part in (as seller or visitor).
  - `PATCH /admin/users/:id/status` with `{ isActive: boolean }` deactivates or reactivates the account. Deactivated accounts cannot sign in, existing tokens are rejected with `403` and `code: 'ACCOUNT_DEACTIVATED'`, and messaging is blocked. Listings stay publicly visible.
  - `POST /admin/users/:id/warnings` with `{ message }` (1–1000 chars) stores an in-app warning; `DELETE /admin/users/:id/warnings/:warningId` removes it. Warnings are returned by `POST /users/userInfo` so the account holder sees them on My account. No email is sent.
  - `GET` / `DELETE /admin/users/conversations/:platform/:conversationId` (`platform` is `auto` or `groceries`) read or permanently delete a conversation thread.
- Public signups always receive the `Visitors` role. They cannot choose or submit a role; becoming a Client requires explicit workspace creation.
- Configure the sole Admin with `ADMIN_PASSWORD` and `MONGODB_URI_USERS` in the environment, then run `npm run setup:admin`. The script hashes the password, provisions the username `Admin`, and demotes any other Admin accounts to `Client`.
- The Admin password is never stored in source code. Use a strong password and do not print it in logs.
- Configure `JWT_SECRET` as an App Runner runtime secret referencing AWS Secrets Manager, with an instance role limited to `secretsmanager:GetSecretValue` for that secret. Existing sessions must sign in again after the JWT signing key changes.

## Property management

- Property-management features are integrated into the Awaab LLC frontend at `/property-management`; the API is mounted at `/property-management/api`.
- Configure `MONGODB_DB_PROPERTY_MANAGEMENT` (defaults to `PropertyManagement`) to keep properties, users, leases, maintenance, accounting, and visitor inquiries in their own database.
- Public visitors can browse vacant listings and send inquiries from the listing or contact page. Awaab Admins can review visitor messages in the property dashboard.
- Signed-in Awaaab accounts can report public property listings via `POST /safety/property/reports` with `kind: "listing"`. Company admins review reports through the existing safety dashboard, and can hide or restore a property without changing its rental status. Hidden properties are excluded from public listing, detail and inquiry endpoints; existing signed image links can remain usable until they expire. Hide/restore uses a MongoDB transaction and requires the property and default database connections to share a MongoDB client. The moderation flow and operational response procedures still require real environment validation.
- Property admin access uses the existing Awaab account and Admin role. Only Awaab Admins can list, create, update, or delete property-management users; property accounts cannot be assigned the admin role.
- Property creation is limited to company admins and owners creating their own listings; managers cannot create properties or change ownership. Managers can still edit other permitted property fields. This restriction applies to all API clients after deployment.
- A verified, active Awaaab Client can use the same Awaaab account to enter Property Management. On first entry the client creates their own office with `POST /property-management/api/auth/provision` (same pattern as `POST /auto/user` and `POST /groceries/user`): it creates an active property account with the same email and the `owner` role, stores an unguessable placeholder password (the client signs in through the Awaaab session), and records `property-management` in the Awaaab account's `platforms`. If an active property account with that email already exists (for example one created by an Awaab Admin), it is returned unchanged and its role continues to control permissions; inactive property accounts are refused. `GET /property-management/api/auth/me` returns the linked property profile; Visitors and unverified or deactivated Clients are denied.
- Owners, tenants, managers, and contractors can continue signing in with property accounts created by an Awaab Admin. Property-only sessions are stored separately from the Awaaab Client session. Property photos, contract files, voucher attachments and payment proofs are stored in S3 (`PROPERTY_S3_BUCKET`, defaulting to `AUTOHUB_S3_BUCKET`) under the `property-management/` prefix; the API stores keys and returns one-hour presigned GET URLs as `imageUrls`/`fileUrl`/`attachmentUrl`/`proofUrl`, plus the raw `imageKeys` that clients must send back in `imageUrls` when editing. The instance role needs `s3:GetObject`/`s3:PutObject` on `property-management/*`. Legacy `/uploads/...` paths pointed at the ephemeral instance disk and are no longer served.
- Accounting: `GET/POST /property-management/api/vouchers` (multipart `attachment`) and `POST /vouchers/:id/reverse` book double-entry journal entries through `propertyManagement/services/accountingService.js`; reversals create a `REV-<serial>` voucher with mirrored entries and adjust account balances. `POST /payments` (multipart `proofFile`) lets tenants submit a `pending` payment and admins/managers record a `paid` one (booked immediately as a rent receipt voucher for the property's owner); `PATCH /payments/:id/approve` books a pending one. `GET /payments` merges payment records with unlinked rent/deposit vouchers. `GET /accounting/transactions` is a voucher-derived ledger (receipt → income, owner payout → payout, other payment → expense), scoped to the owner's properties for owner accounts. Mutations require the admin or manager role; writes run in MongoDB transactions, so the database must be a replica set (Atlas is).
- Properties carry a photo gallery (`image_urls`, up to 10 JPEG/PNG/WebP files of 5 MB each). `POST`/`PATCH /property-management/api/properties` accept `images` (multiple files; the legacy single `image` field still works) plus `imageUrls` (JSON array of retained photo URLs in display order). The first photo is the cover and is mirrored into `image_url` for older clients; a `PATCH` that sends neither `images` nor `imageUrls` leaves the gallery untouched. Owner and public property endpoints return `imageUrls`, falling back to the legacy single `image_url`.
  Authenticated property lists also return `allImageKeys` (including unresolved legacy entries) and `ownershipRevision`. For concurrency-safe gallery edits, send `expectedImageUrls` as the original JSON array alongside the retained `imageUrls`; stale changes receive 409. Company admins can send the original `ownershipRevision` as `expectedOwnership` together with a complete `ownerships` array; valid owners must total 100%, and stale changes receive 409. These checks are optional for older clients. Files uploaded before a concurrent edit is detected may remain unattached in storage. New mobile editing requires these backend changes to be deployed.
- Direct uploads are **not ready for release**. Backend runtime `PROPERTY_DIRECT_UPLOADS_ENABLED` defaults off; only the exact value `true` enables the authenticated presign route and the new contract `fileKey`, payment `proofKey` and voucher `attachmentKey` inputs. When disabled, those requests return 503. Legacy multipart and gallery `imageUrls` remain supported. The React frontend separately defaults to multipart; `VITE_PROPERTY_DIRECT_UPLOADS=true` is a build-time opt-in and requires the backend flag as well.
  - Presigned keys are bound to the uploader: `property-management/<folder>/<userId>/<uuid>.<ext>`. When a client submits `fileKey`/`proofKey`/`attachmentKey`, or a new key in the gallery `imageUrls`, the backend requires that shape for the matching folder, rejects keys issued to another account (403), and issues `s3:HeadObject` to confirm the object exists (400 otherwise; a 403 from S3 is treated the same because HEAD on a missing key returns 403 when the role lacks `s3:ListBucket`) with the content type, 1-byte-to-limit size and AES256 encryption the policy enforced (400 otherwise). Gallery edits may only retain stored keys already on that property record; any other stored key is rejected (400), and direct gallery keys return 503 while the flag is off. The instance role therefore also needs `s3:GetObject` (HeadObject) on `property-management/*`, which the existing grant covers.
  - Remaining release blockers: legacy `fileUrl`/external http(s) gallery values are still accepted as plain links; multipart still faces Lambda payload limits. The private AutoHub bucket CORS now allows POST/PUT/GET/HEAD from the production and local web origins and passed a real HTTP 204 presigned-POST/HEAD/delete smoke test.
- Existing property records are not copied automatically. To migrate, set `SOURCE_MONGODB_URI` (including the source database name) and `MONGODB_URI_USERS`, then run `npm run migrate:property` for a dry run and `node scripts/migratePropertyManagement.js --apply` to copy (npm can swallow `--apply` in PowerShell). It never overwrites existing documents, skips the old property-admin users (replaced by the Awaab Admin), and is safe to re-run. Copy the source app's `uploads/` files into this backend's `uploads/` folder so property images keep working.
- The WhatsApp send endpoint (`POST /property-management/api/whatsapp/send`) is Awaab-Admin-only and only accepts Meta Graph `https://graph.facebook.com/vX/<id>/messages` URLs.

## AutoHub

- AutoHub is mounted under `/auto`; vehicle data uses the copied `CarShop.usedCars` collection, while identity and platform access use the shared Awaaab `users` collection (`platforms` records enabled workspaces).
- One `MONGODB_URI_USERS` connection can access the copied `users`, `Delivery`, `resume`, and `CarShop` databases; `MONGODB_DB_DELIVERY`, `MONGODB_DB_RESUME`, and `MONGODB_DB_CARSHOP` select each platform database. Set per-platform URI overrides only if a platform is later moved to another cluster.
- Resume has explicit collection schemas in `models/resume.js`. Delivery uses `models/delivery.js` to expose per-collection schemas without dropping unknown copied fields; replace these permissive schemas with explicit field definitions when its legacy contracts are documented.
- The Awaaab React frontend uses its signed-in, email-verified account for AutoHub access; vehicle ownership is derived from that user's `_id` in the verified token, not request fields. Public marketplace responses omit owner IDs and email addresses.
- Registered Visitors/Clients start a vehicle conversation with `POST /auto/conversations`, then read/reply through `/auto/conversations/:id` using authenticated account ownership. Message writes are rate-limited.
- Signed-in AutoHub owners use `GET /auto/messages/inbox`, `GET /auto/messages/inbox/:id`, and `POST /auto/messages/inbox/:id/reply`. The backend scopes conversations by the verified account `_id`; visitor contact details are shared only with that listing's owner and the guest thread.
- Vehicle photos use the private `AUTOHUB_S3_BUCKET`. `POST /auto/usedCars/photo-upload-url` returns a five-minute presigned PUT scoped to the signed-in owner's `autohub/<userId>/` prefix; public and owner vehicle APIs return one-hour presigned GETs. The App Runner instance role needs only `s3:GetObject` and `s3:PutObject` on that prefix; no S3 credentials belong in the frontend.
- Grocery product photos use the same bucket and existing `autohub/<userId>/` permissions, under `autohub/<userId>/groceries/`. `POST /groceries/products/photo-upload-url` requires a verified grocery-enabled Client, accepts JPEG/PNG/WebP up to 10 MB and returns a five-minute presigned PUT; listing responses use one-hour signed GETs. The bucket CORS policy must permit browser PUTs and the Content-Type and x-amz-server-side-encryption headers. Uploaded objects are not deleted when removed from a listing.
- `POST /auto/user` provisions the signed-in account, `GET /auto/user` reads its profile, and `GET /auto/usedCars/viewAll` lists public inventory.
- `GET /auto/usedCars`, `POST /auto/usedCars`, `POST /auto/usedCars/edit`, and `POST /auto/usedCars/delete` require a valid account token and restrict mutations and private listings to that account's email.
- Registered Visitors/Clients can return to `/user` to list and continue their stored AutoHub conversations, including after a new sign-in.
- Signed-in AutoHub owners use `GET /auto/messages/inbox`, `GET /auto/messages/inbox/:id`, and `POST /auto/messages/inbox/:id/reply`. The backend scopes conversations by the verified account `_id`; visitor name/email are visible only to that vehicle's owner and the guest thread.
- AutoHub has no separate login or registration endpoints; it uses the same verified Awaaab account and JWT flow as other protected Awaaab features.

### Updating copied AutoHub vehicles

- Legacy databases are already copied into the Awaaab Atlas cluster; this utility does not copy databases or create duplicate AutoHub accounts.
- `npm run migrate:autohub` is read-only and reports whether copied vehicle owners match verified Awaaab accounts, whether IDs conflict, and how many records need an `ownerId` backfill.
- After supplying a rotated `MONGODB_URI_USERS`, review the plan and run `npm run migrate:autohub -- --apply` to add `auto` to matching users' `platforms` and backfill stable vehicle owner IDs in `CarShop.usedCars`. Apply mode refuses to write if owners are missing/unverified or IDs conflict.
- The shared Awaaab user record stores platform membership in `platforms`; old copied AutoHub user/password documents are not used for authentication.

If you want me to continue: I can centralize multiple DBs (create separate connections), add simple integration tests, or replace hard-coded data with seeded collections.

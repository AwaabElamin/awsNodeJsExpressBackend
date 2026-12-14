const assert = require('node:assert/strict');
const { test } = require('node:test');
const mongoose = require('mongoose');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret';

function mockModule(name, exports) {
    const filename = require.resolve(name);
    require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const ids = {
    client: new mongoose.Types.ObjectId(),
    otherClient: new mongoose.Types.ObjectId(),
    visitor: new mongoose.Types.ObjectId(),
    project: new mongoose.Types.ObjectId(),
    request: new mongoose.Types.ObjectId(),
    brief: new mongoose.Types.ObjectId(),
    convertedBrief: new mongoose.Types.ObjectId()
};
const accounts = {
    client: { _id: ids.client, email: 'client@example.invalid', role: 'Client', firstname: 'Cleo', lastname: 'Client', isActive: true },
    otherClient: { _id: ids.otherClient, email: 'other@example.invalid', role: 'Client', isActive: true },
    visitor: { _id: ids.visitor, email: 'visitor@example.invalid', role: 'Visitors', isActive: true }
};
const store = { projects: [], briefs: {} };
const calls = { adminUpdates: [], requestUpdates: [], converted: [] };

function ownedProject(id, ownerId) {
    return store.projects.find((project) => String(project._id) === String(id) && String(project.ownerId) === String(ownerId)) || null;
}

mockModule('../models/accountDeletion', { hasDeletedEmail: async () => false });
mockModule('../models/users', {
    findByEmail: async (email) => Object.values(accounts).find((account) => account.email === email) || null,
    getManagedAccountForAdmin: async (id) => Object.values(accounts).find((account) => String(account._id) === String(id)) || null
});
mockModule('../models/clientProject', {
    createForOwner: async (owner, fields) => {
        const project = { _id: ids.project, ownerId: owner._id, ownerEmail: owner.email, status: 'requested', requests: [], ...fields };
        store.projects.push(project);
        return project;
    },
    listForOwner: async (ownerId) => store.projects.filter((project) => String(project.ownerId) === String(ownerId)).map((project) => ({ _id: project._id, name: project.name, status: project.status })),
    getForOwner: async (id, ownerId) => ownedProject(id, ownerId),
    updateForOwner: async (id, ownerId, fields) => {
        const project = ownedProject(id, ownerId);
        if (!project || !['requested', 'needs_info'].includes(project.status)) return null;
        Object.assign(project, fields, { status: 'requested', clientMessage: '' });
        return project;
    },
    updateRequestForOwner: async (id, ownerId, requestId, fields) => {
        const project = ownedProject(id, ownerId);
        const request = project && project.requests.find((item) => String(item._id) === String(requestId));
        if (!request || !['requested', 'needs_info'].includes(request.status)) return null;
        Object.assign(request, fields, { status: 'requested', clientMessage: '' });
        return project;
    },
    addRequestForOwner: async (id, ownerId, request) => {
        const project = ownedProject(id, ownerId);
        if (!project) return null;
        project.requests.push({ _id: ids.request, status: 'requested', ...request });
        return project;
    },
    listForAdmin: async (filter) => store.projects.filter((project) => !filter.ownerId || String(project.ownerId) === String(filter.ownerId)),
    getForAdmin: async (id) => store.projects.find((project) => String(project._id) === String(id)) || null,
    updateForAdmin: async (id, fields) => {
        const project = store.projects.find((item) => String(item._id) === String(id));
        if (!project) return null;
        calls.adminUpdates.push(fields);
        Object.assign(project, fields);
        return project;
    },
    updateRequestForAdmin: async (id, requestId, fields) => {
        const project = store.projects.find((item) => String(item._id) === String(id));
        const request = project && project.requests.find((item) => String(item._id) === String(requestId));
        if (!request) return null;
        calls.requestUpdates.push(fields);
        Object.assign(request, fields);
        return project;
    },
    createFromBriefForAdmin: async (owner, briefId, fields) => {
        const project = { _id: new mongoose.Types.ObjectId(), ownerId: owner._id, briefId, status: 'requested', requests: [], ...fields };
        store.projects.push(project);
        calls.converted.push(project);
        return project;
    },
    setPlan: async (id, plan) => {
        const project = store.projects.find((item) => String(item._id) === String(id));
        if (!project) return null;
        project.plan = plan;
        project.planDecision = null;
        return project;
    },
    recordPlanDecision: async (id, ownerId, decision, extra) => {
        const project = ownedProject(id, ownerId);
        if (!project || !project.plan) return null;
        Object.assign(project, extra, { planDecision: { choice: decision.choice, at: new Date(), planVersion: decision.planVersion } });
        if (decision.choice !== 'discuss') project.status = 'reviewing';
        return project;
    },
    confirmPlan: async (id, by, analysis) => {
        const project = store.projects.find((item) => String(item._id) === String(id));
        if (!project || !project.plan) return null;
        Object.assign(project, { analysis, planConfirmed: { at: new Date(), by, planVersion: analysis.basedOnPlanVersion }, status: 'proposal_sent' });
        return project;
    }
});
mockModule('../models/clientBrief', {
    listForAdmin: async () => Object.values(store.briefs),
    getForAdmin: async (id) => store.briefs[String(id)] || null,
    markConverted: async (id, projectId) => {
        const brief = store.briefs[String(id)];
        brief.status = 'converted';
        brief.projectId = projectId;
        return brief;
    }
});

const JwtManager = require('../jwt/jwtManager');
const auth = require('../controllers/auth');
const requireClient = require('../middleware/requireClient');
const clientProjects = require('../controllers/clientProjects');
const adminClientProjects = require('../controllers/adminClientProjects');
const clientBriefs = require('../controllers/clientBriefs');
const { validateProjectInput, validateRequestInput, isReadableText, scopePoints } = require('../lib/clientProjectInput');

function response() {
    return {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; }
    };
}
const bearer = (email) => ({ authorization: `Bearer ${new JwtManager().generate({ email })}` });

async function asClient(email) {
    const req = { headers: bearer(email) };
    const res = response();
    let passed = false;
    await auth.authorize(req, res, () => { passed = true; });
    if (!passed) return { req, res, passed };
    passed = false;
    await requireClient(req, res, () => { passed = true; });
    return { req, res, passed };
}

const validProject = {
    // 1 — Planning
    name: '  Booking portal  ',
    type: 'Web application',
    industry: 'Healthcare or clinic',
    businessSize: '2–10 people',
    country: 'Sudan',
    city: 'Khartoum',
    primaryGoal: 'Take bookings or appointments online',
    secondaryGoals: ['Reduce manual work for my team'],
    painPoints: ['Everything is handled by phone or WhatsApp', 'Orders or bookings get lost or doubled'],
    successMeasures: ['Fewer phone calls and messages', 'Fewer errors (double bookings, wrong orders)'],
    budgetRange: '$5,000–$10,000',
    targetDate: '2027-03-15',
    timelineFlexibility: 'Some flexibility',
    decisionMakerRole: 'Me',
    decisionMakerName: 'Dr. Amal Hassan',
    contactMethod: 'WhatsApp',
    contactPhone: '+249 900 000 000',
    // 2 — Requirements
    userRoles: [
        { role: 'Registered customer or member', count: '101–1,000', capabilities: ['Book an appointment or reservation', 'Receive notifications (email, SMS, WhatsApp)', 'Create an account and sign in'] },
        { role: 'Staff or employee', count: '1–10', capabilities: ['Approve or process orders and bookings', 'View reports and statistics'] }
    ],
    features: [
        { key: 'booking', priority: 'must', details: ['Appointments with staff'] },
        { key: 'notifications', details: ['SMS', 'WhatsApp'] },
        { key: 'accounts', details: ['Phone number and code'] },
        { key: 'orders_admin', details: ['View and confirm'] },
        { key: 'reports', details: ['Sales or bookings over time'] },
        { key: 'payments', details: ['Mobile money or local wallet'] },
        { key: 'other', customTitle: 'Dentist profile pages', priority: 'could' }
    ],
    devices: ['Mobile web', 'Desktop web', 'Mobile web'],
    languages: ['Arabic', 'English'],
    accessibility: 'Not required',
    // 3 — Design
    designStyle: 'Clean and minimal',
    references: [{ url: 'example-clinic.com', likes: ['Layout and structure'] }],
    assets: { logo: 'have', text: 'need', photos: 'have', domain: 'have', hosting: 'not_sure', brandColors: 'need' },
    // 4 — Development
    existingWebsite: 'Yes, replace it',
    existingWebsiteUrl: 'https://old-clinic.example.com',
    existingSystems: ['Spreadsheets (Excel or Google Sheets)', 'WhatsApp groups'],
    dataMigration: 'Yes, a small amount (under 1,000 records)',
    hostingPreference: 'Awaaab LLC hosts and manages it',
    contentProvider: 'We provide some; Awaaab LLC creates the rest',
    integrations: ['Email or messaging', 'Payments or billing', 'Email or messaging'],
    // 5 — Testing
    uatTesters: ['Me', 'My staff'],
    testData: 'We can provide real sample data',
    acceptanceMethod: 'A live demo session together',
    // 6 — Deployment
    launchApproach: 'Soft launch to a small group first',
    trainingNeeds: 'One training session for my team',
    // 7 — Maintenance
    contentMaintainer: 'My team updates content ourselves',
    supportLevel: 'Monthly maintenance plan',
    updateFrequency: 'Weekly',
    notes: 'Ramadan hours differ from the rest of the year.'
};
const gibberish = 'dskljfgdl lkdfkfvmc lkjdirjf llkjdfd lkmnvnnfiu lls;so0juf kkkd j ;ljfkjfdiin l;s;djj knvvv llkdhy kdkdhg llskdhg assdf kkfhht kkjhf kkdjhg';

const validRequest = {
    kind: 'Add a new feature',
    relatedFeature: 'Notifications and reminders',
    userRole: 'Registered customer or member',
    summary: 'Send a second reminder two hours before the appointment.',
    outcomes: ['A notification is sent (email, SMS, WhatsApp)'],
    example: 'A patient with a 10:00 visit gets a text at 08:00.',
    priority: 'high',
    targetDate: '2027-01-10'
};
const savedProjectShape = { features: validProject.features.map((f) => ({ ...f, label: f.key === 'other' ? 'Something else (name it)' : f.key === 'booking' ? 'Online booking or appointments' : 'Notifications and reminders' })), userRoles: validProject.userRoles };

test('readable-text check rejects keyboard mashing but accepts real English and Arabic', () => {
    assert.equal(isReadableText(gibberish), false);
    assert.equal(isReadableText('Patients should be able to see available times and book an appointment.'), true);
    assert.equal(isReadableText('نظام حجز مواعيد للعيادة مع تذكير عبر الرسائل'), true);
    assert.equal(isReadableText('ok'), true);
});

test('closed-form validation accepts a complete SDLC payload and rejects missing or unknown choices', () => {
    const ok = validateProjectInput(validProject);
    assert.equal(ok.error, undefined, ok.error);
    assert.equal(ok.fields.name, 'Booking portal');
    assert.deepEqual(ok.fields.integrations, ['Email or messaging', 'Payments or billing']);
    assert.deepEqual(ok.fields.devices, ['Mobile web', 'Desktop web']);
    assert.equal(ok.fields.targetDate.toISOString(), '2027-03-15T00:00:00.000Z');
    assert.equal(ok.fields.userRoles.length, 2);
    assert.equal(ok.fields.features[0].label, 'Online booking or appointments');
    assert.equal(ok.fields.features[1].priority, 'must');
    assert.equal(ok.fields.features.find((f) => f.key === 'other').customTitle, 'Dentist profile pages');
    assert.equal(ok.fields._capabilityCheck, undefined);
    assert.equal(ok.fields.references[0].url, 'https://example-clinic.com/');
    assert.equal(ok.fields.assets.hosting, 'not_sure');
    assert.equal(ok.fields.industryOther, '');

    assert.match(validateProjectInput({ name: 'x' }).error, /Project type/);
    assert.match(validateProjectInput({ ...validProject, industry: 'Other' }).error, /Industry \(other\) is required/);
    assert.match(validateProjectInput({ ...validProject, primaryGoal: 'Get rich' }).error, /Primary goal/);
    assert.match(validateProjectInput({ ...validProject, painPoints: [] }).error, /What is difficult today/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [] }).error, /at least one type of user/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [{ role: 'Staff or employee', count: '1–10', capabilities: [] }] }).error, /what they can do/);
    assert.match(validateProjectInput({ ...validProject, features: [{ key: 'teleport' }] }).error, /not in the feature list/);
    assert.match(validateProjectInput({ ...validProject, features: [{ key: 'offline' }] }).error, /not available for a Web application/);
    assert.match(validateProjectInput({ ...validProject, features: [{ key: 'payments' }] }).error, /Which payment methods/);
    assert.match(validateProjectInput({ ...validProject, features: [{ key: 'other', customTitle: gibberish.slice(0, 60) }] }).error, /readable text/);
    assert.match(validateProjectInput({ ...validProject, devices: [] }).error, /Devices/);
    assert.match(validateProjectInput({ ...validProject, assets: { ...validProject.assets, domain: '' } }).error, /Domain name/);
    assert.match(validateProjectInput({ ...validProject, existingWebsite: 'Yes, keep it and extend it', existingWebsiteUrl: '' }).error, /Existing website link is required/);
    assert.match(validateProjectInput({ ...validProject, references: [{ url: 'not a url', likes: ['Colours'] }] }).error, /valid web address/);
    assert.match(validateProjectInput({ ...validProject, supportLevel: '' }).error, /Support after launch/);
    assert.match(validateProjectInput({ ...validProject, notes: gibberish }).error, /readable text/);
    assert.match(validateProjectInput({ ...validProject, targetDate: '15/12/2026' }).error, /Target date/);

    // Consistency rules learned from a real "tick everything" submission.
    assert.match(validateProjectInput({ ...validProject, painPoints: validProject.painPoints.concat(['No online presence at all', 'Data lives in spreadsheets or paper']) }).error, /at most 3/);
    assert.match(validateProjectInput({ ...validProject, devices: ['Android app'] }).error, /Devices for a Web application/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [{ role: 'Customer or visitor (no account)', count: '1–10', capabilities: ['Manage other users and permissions'] }] }).error, /does not fit "Customer or visitor/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [validProject.userRoles[1], validProject.userRoles[1]] }).error, /added twice/);
    assert.match(validateProjectInput({ ...validProject, country: 'google' }).error, /Country/);
    assert.match(validateProjectInput({ ...validProject, country: 'Other', countryOther: 'Mars' }).error, /at least 2 words/);
    assert.match(validateProjectInput({ ...validProject, contactPhone: '12' }).error, /7 to 15 digits/);
    assert.match(validateProjectInput({ ...validProject, contactPhone: '' }).error, /phone number is required when you choose WhatsApp/);
    assert.match(validateProjectInput({ ...validProject, existingSystems: ['None', 'WhatsApp groups'] }).error, /cannot be combined/);
    assert.match(validateProjectInput({ ...validProject, existingWebsite: 'No website yet', existingWebsiteUrl: '', existingSystems: ['None'], dataMigration: 'Yes, a large amount' }).error, /no data to move/);
    assert.match(validateProjectInput({ ...validProject, integrations: validProject.integrations.concat(['Maps or delivery tracking', 'Accounting or CRM', 'Scheduling or calendars']) }).error, /at most 4/);
    assert.match(validateProjectInput({ ...validProject, notes: 'mnuyt gfrok lnhyt aewrtyn okjuygbh vcfredsa ljhyub' }).error, /readable text/);
    const approverFromAccount = validateProjectInput({ ...validProject, decisionMakerRole: 'Me', decisionMakerName: '' }, { firstname: 'Hashim', lastname: 'Hash' });
    assert.equal(approverFromAccount.fields.decisionMakerName, 'Hashim Hash');
    assert.match(validateProjectInput({ ...validProject, decisionMakerRole: 'A manager or director', decisionMakerName: 'Mjuhgt' }).error, /at least 2 words/);

    // Cross-field rules learned from the third real submission.
    assert.match(validateProjectInput({ ...validProject, features: [{ key: 'pages_basic' }] }, undefined, { now: new Date('2026-11-01') }).error, /not available for a Web application/);
    const webBasics = { ...validProject, type: 'Website', features: [{ key: 'pages_basic', details: ['Home', 'Contact'] }], integrations: [] };
    assert.match(validateProjectInput(webBasics).error, /can "Book an appointment or reservation", but no feature provides it. Add "Online booking or appointments"/);
    const noPaymentFeature = { ...validProject, features: validProject.features.filter((f) => f.key !== 'payments') };
    assert.match(validateProjectInput(noPaymentFeature).error, /integration "Payments or billing" needs a feature/);
    assert.match(validateProjectInput({ ...validProject, uatTesters: ['Awaaab LLC only', 'Me'] }).error, /cannot be combined/);
    assert.match(validateProjectInput({ ...validProject, businessSize: 'Just me', uatTesters: ['Me', 'My staff'] }).error, /no staff to test/);
    assert.match(validateProjectInput({ ...validProject, targetDate: '2026-11-10' }, undefined, { now: new Date('2026-11-01T12:00:00Z') }).error, /at least 14 days from today \(2026-11-15 or later\)/);
    assert.equal(validateProjectInput({ ...validProject, targetDate: '2026-11-15' }, undefined, { now: new Date('2026-11-01T12:00:00Z') }).error, undefined);
    assert.match(validateProjectInput({ ...validProject, name: 'shhhshhh' }).error, /Project name does not look like readable text/);
    assert.equal(isReadableText('Hashim'), true);
    assert.equal(isReadableText('بسم الله الرحمن الرحيم'), true);

    // Relationship rules learned from the fourth real submission.
    assert.match(validateProjectInput({ ...validProject, primaryGoal: 'Sell products online' }).error, /main goal is "Sell products online", but no feature delivers it. Add "Online ordering or shopping cart" or "Product or service catalogue"/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [validProject.userRoles[1]] }).error, /used by customers, but no customer user type is listed/);
    assert.match(validateProjectInput({ ...validProject, userRoles: [validProject.userRoles[0]], features: validProject.features.filter((f) => f.key !== 'orders_admin' && f.key !== 'reports').concat([{ key: 'inventory', details: ['Low-stock alerts for staff'] }]) }).error, /used by your team, but no staff/);
    assert.match(validateProjectInput({ ...validProject, features: validProject.features.map((f) => ({ ...f, priority: 'must' })) }).error, /Every feature is marked "Must have"/);
    assert.match(validateProjectInput({ ...validProject, features: validProject.features.map((f) => (f.key === 'accounts' ? { ...f, details: ['Email and password', 'Not sure'] } : f)) }).error, /"Not sure" cannot be combined/);
    assert.match(validateProjectInput({ ...validProject, features: validProject.features.map((f) => (f.key === 'booking' ? { ...f, details: ['Appointments with staff', 'Tables or seats', 'Rooms or venues'] } : f)) }).error, /at most 2 options/);
    assert.match(validateProjectInput({ ...validProject, budgetRange: 'Under $2,500' }).error, /more than "Under \$2,500" usually covers. This scope usually fits "\$5,000–\$10,000"/);
    assert.equal(validateProjectInput({ ...validProject, budgetRange: 'Need guidance' }).error, undefined);
    assert.match(validateProjectInput({ ...validProject, existingWebsite: 'No website yet', existingWebsiteUrl: '', existingSystems: ['None'], dataMigration: 'Not sure' }).error, /no data to move/);
    const mappedOther = validateProjectInput({ ...validProject, type: 'Website', devices: ['Desktop web'], features: validProject.features.map((f) => (f.key === 'other' ? { key: 'other', customTitle: 'Stock or inventory tracking', priority: 'could', details: ['Low-stock alerts for staff'] } : f)) });
    assert.equal(mappedOther.error, undefined, mappedOther.error);
    assert.equal(mappedOther.fields.features.find((f) => f.key === 'inventory').customTitle, '');
    assert.equal(scopePoints(validateProjectInput(validProject).fields.features), 18);

    assert.equal(validateRequestInput(validRequest, savedProjectShape).error, undefined);
    assert.equal(validateRequestInput({ ...validRequest, priority: undefined }, savedProjectShape).fields.priority, 'normal');
    assert.match(validateRequestInput({ ...validRequest, relatedFeature: 'Teleport' }, savedProjectShape).error, /Which feature it concerns/);
    assert.match(validateRequestInput({ ...validRequest, userRole: 'Aliens' }, savedProjectShape).error, /Who it is for/);
    assert.match(validateRequestInput({ ...validRequest, summary: 'Too short' }, savedProjectShape).error, /at least 6 words/);
    assert.match(validateRequestInput({ ...validRequest, summary: gibberish.slice(0, 120) }, savedProjectShape).error, /readable text/);
    assert.match(validateRequestInput({ ...validRequest, outcomes: [] }, savedProjectShape).error, /What should be true/);
    assert.match(validateRequestInput({ ...validRequest, priority: 'urgent' }, savedProjectShape).error, /Priority/);
});

test('visitors are refused with CLIENT_ROLE_REQUIRED and anonymous callers get 401', async () => {
    const visitor = await asClient(accounts.visitor.email);
    assert.equal(visitor.passed, false);
    assert.equal(visitor.res.statusCode, 403);
    assert.equal(visitor.res.body.code, 'CLIENT_ROLE_REQUIRED');

    const anonymous = response();
    let passed = false;
    await auth.authorize({ headers: {} }, anonymous, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(anonymous.statusCode, 401);
});

test('a client can create a project, list it, and read it back without admin notes leaking', async () => {
    const { req, passed } = await asClient(accounts.client.email);
    assert.equal(passed, true);
    assert.equal(String(req.client._id), String(ids.client));

    const bad = response();
    await clientProjects.create({ ...req, body: { name: 'No summary' } }, bad, assert.ifError);
    assert.equal(bad.statusCode, 400);

    const created = response();
    await clientProjects.create({ ...req, body: validProject }, created, assert.ifError);
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.data.name, 'Booking portal');
    assert.equal(String(created.body.data.ownerId), String(ids.client));
    assert.ok(created.body.data.plan, 'an automatic plan is attached on creation');
    assert.equal(created.body.data.plan.phases[0].number, 1);
    assert.equal(created.body.data.adminNotes, undefined);

    const list = response();
    await clientProjects.listMine(req, list, assert.ifError);
    assert.equal(list.body.data.length, 1);

    const detail = response();
    await clientProjects.getMine({ ...req, params: { id: String(ids.project) } }, detail, assert.ifError);
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.body.data.status, 'requested');

    const invalid = response();
    await clientProjects.getMine({ ...req, params: { id: 'not-an-id' } }, invalid, assert.ifError);
    assert.equal(invalid.statusCode, 404);
});

test('the client decides on the automatic plan with one click', async () => {
    const { req } = await asClient(accounts.client.email);
    const project = store.projects.find((item) => String(item._id) === String(ids.project));
    assert.ok(project.plan);

    const bad = response();
    await clientProjects.decidePlan({ ...req, params: { id: String(ids.project) }, body: { choice: 'maybe' } }, bad, assert.ifError);
    assert.equal(bad.statusCode, 400);

    const fullScopeUnavailable = project.plan.decisions.some((decision) => decision.key === 'full_scope');
    if (!fullScopeUnavailable) {
        const noFull = response();
        await clientProjects.decidePlan({ ...req, params: { id: String(ids.project) }, body: { choice: 'full_scope' } }, noFull, assert.ifError);
        assert.equal(noFull.statusCode, 400);
    }

    const discuss = response();
    await clientProjects.decidePlan({ ...req, params: { id: String(ids.project) }, body: { choice: 'discuss' } }, discuss, assert.ifError);
    assert.equal(discuss.statusCode, 200);
    assert.equal(project.planDecision.choice, 'discuss');
    assert.equal(project.status, 'requested');

    const accept = response();
    await clientProjects.decidePlan({ ...req, params: { id: String(ids.project) }, body: { choice: 'accept_phase1' } }, accept, assert.ifError);
    assert.equal(accept.statusCode, 200);
    assert.equal(project.planDecision.choice, 'accept_phase1');
    assert.equal(project.status, 'reviewing');
    assert.match(accept.body.message, /Plan accepted/);

    // Admin confirms the plan → requirements analysis generated, status proposal_sent.
    const confirmed = response();
    await adminClientProjects.confirmPlan({ params: { id: String(ids.project) }, admin: { email: 'admin@local.invalid' } }, confirmed, assert.ifError);
    assert.equal(confirmed.statusCode, 200);
    assert.equal(project.status, 'proposal_sent');
    assert.equal(project.planConfirmed.by, 'admin@local.invalid');
    assert.ok(project.analysis && project.analysis.functional.length >= 1);
    assert.equal(project.analysis.basedOnPlanVersion, project.plan.version);

    const noPlan = response();
    const other = store.projects.find((item) => String(item.ownerId) === String(ids.client) && !item.plan);
    if (other) {
        await adminClientProjects.confirmPlan({ params: { id: String(other._id) }, admin: { email: 'admin@local.invalid' } }, noPlan, assert.ifError);
        assert.equal(noPlan.statusCode, 409);
    }
    project.status = 'requested';
    project.planDecision = null;
});

test('a client can add a feature request only to their own project', async () => {
    const owner = await asClient(accounts.client.email);
    const other = await asClient(accounts.otherClient.email);
    const request = validRequest;

    const foreign = response();
    await clientProjects.addRequest({ ...other.req, params: { id: String(ids.project) }, body: request }, foreign, assert.ifError);
    assert.equal(foreign.statusCode, 404);

    const bad = response();
    await clientProjects.addRequest({ ...owner.req, params: { id: String(ids.project) }, body: { title: 'x' } }, bad, assert.ifError);
    assert.equal(bad.statusCode, 400);

    const ok = response();
    await clientProjects.addRequest({ ...owner.req, params: { id: String(ids.project) }, body: request }, ok, assert.ifError);
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.body.data.requests.length, 1);
    assert.equal(ok.body.data.requests[0].summary, 'Send a second reminder two hours before the appointment.');
    assert.equal(ok.body.data.requests[0].priority, 'high');

    const otherList = response();
    await clientProjects.listMine(other.req, otherList, assert.ifError);
    assert.equal(otherList.body.data.length, 0);
});

test('admin asks for more information and the client revises; locked items cannot be edited', async () => {
    const owner = await asClient(accounts.client.email);
    const project = store.projects.find((item) => String(item._id) === String(ids.project));

    const missingMessage = response();
    await adminClientProjects.update({ params: { id: String(ids.project) }, body: { status: 'needs_info' } }, missingMessage, assert.ifError);
    assert.equal(missingMessage.statusCode, 400);
    assert.match(missingMessage.body.message, /what information is missing/);

    const asked = response();
    await adminClientProjects.update({ params: { id: String(ids.project) }, body: { status: 'needs_info', clientMessage: 'Which dentists and how many rooms?' } }, asked, assert.ifError);
    assert.equal(asked.statusCode, 200);
    assert.equal(project.status, 'needs_info');
    assert.equal(project.clientMessage, 'Which dentists and how many rooms?');

    const badEdit = response();
    await clientProjects.updateMine({ ...owner.req, params: { id: String(ids.project) }, body: { ...validProject, notes: gibberish } }, badEdit, assert.ifError);
    assert.equal(badEdit.statusCode, 400);

    const revised = response();
    await clientProjects.updateMine({ ...owner.req, params: { id: String(ids.project) }, body: { ...validProject, name: 'Booking portal v2' } }, revised, assert.ifError);
    assert.equal(revised.statusCode, 200);
    assert.equal(revised.body.data.name, 'Booking portal v2');
    assert.equal(revised.body.data.status, 'requested');
    assert.equal(revised.body.data.clientMessage, '');

    project.status = 'active';
    const locked = response();
    await clientProjects.updateMine({ ...owner.req, params: { id: String(ids.project) }, body: validProject }, locked, assert.ifError);
    assert.equal(locked.statusCode, 409);
    assert.equal(locked.body.code, 'PROJECT_LOCKED');

    const requestAsked = response();
    await adminClientProjects.updateRequest({ params: { id: String(ids.project), requestId: String(ids.request) }, body: { status: 'needs_info', clientMessage: 'Which phone number should we text?' } }, requestAsked, assert.ifError);
    assert.equal(requestAsked.statusCode, 200);
    assert.equal(project.requests[0].status, 'needs_info');

    const requestRevised = response();
    await clientProjects.updateMyRequest({ ...owner.req, params: { id: String(ids.project), requestId: String(ids.request) }, body: { ...validRequest, example: 'Use the number on the patient profile.' } }, requestRevised, assert.ifError);
    assert.equal(requestRevised.statusCode, 200);
    assert.equal(project.requests[0].status, 'requested');
    assert.equal(project.requests[0].clientMessage, '');
    assert.match(project.requests[0].example, /patient profile/);
    calls.adminUpdates.length = 0;
    calls.requestUpdates.length = 0;
});

test('admin can review projects, change statuses, and update feature requests', async () => {
    const list = response();
    await adminClientProjects.list({ query: { ownerId: String(ids.client) } }, list, assert.ifError);
    assert.equal(list.body.data.length, 1);

    const badFilter = response();
    await adminClientProjects.list({ query: { status: 'bogus' } }, badFilter, assert.ifError);
    assert.equal(badFilter.statusCode, 400);

    const detail = response();
    await adminClientProjects.get({ params: { id: String(ids.project) } }, detail, assert.ifError);
    assert.equal(detail.body.data.owner.email, accounts.client.email);

    const badStatus = response();
    await adminClientProjects.update({ params: { id: String(ids.project) }, body: { status: 'done' } }, badStatus, assert.ifError);
    assert.equal(badStatus.statusCode, 400);

    const empty = response();
    await adminClientProjects.update({ params: { id: String(ids.project) }, body: {} }, empty, assert.ifError);
    assert.equal(empty.statusCode, 400);

    const updated = response();
    await adminClientProjects.update({ params: { id: String(ids.project) }, body: { status: 'active', adminNotes: ' Kickoff booked. ' } }, updated, assert.ifError);
    assert.equal(updated.statusCode, 200);
    assert.deepEqual(calls.adminUpdates, [{ status: 'active', adminNotes: 'Kickoff booked.' }]);

    const requestUpdated = response();
    await adminClientProjects.updateRequest({ params: { id: String(ids.project), requestId: String(ids.request) }, body: { status: 'approved' } }, requestUpdated, assert.ifError);
    assert.equal(requestUpdated.statusCode, 200);
    assert.deepEqual(calls.requestUpdates, [{ status: 'approved' }]);
    assert.equal(requestUpdated.body.data.requests[0].status, 'approved');

    const missingRequest = response();
    await adminClientProjects.updateRequest({ params: { id: String(ids.project), requestId: String(new mongoose.Types.ObjectId()) }, body: { status: 'approved' } }, missingRequest, assert.ifError);
    assert.equal(missingRequest.statusCode, 404);
});

test('admin converts a legacy public brief into a project profile owned by the matching client', async () => {
    store.briefs[String(ids.brief)] = {
        _id: ids.brief, clientName: 'Cleo Client', clientEmail: accounts.client.email, company: 'Cleo Co', projectName: 'Legacy site', status: 'new',
        createdAt: new Date('2026-03-01'),
        responses: {
            'Your name': 'Cleo Client', 'Email address': accounts.client.email, 'Project name': 'Legacy site', 'Project type': 'Website',
            'Project idea': 'Rebuild the marketing site.', 'Integrations': ['Email or messaging', 'Not a real option'],
            'Estimated budget': '$2,500–$5,000', 'Ideal launch or completion date': '2026-09-01', 'Phone number': '555-0100'
        }
    };
    store.briefs[String(ids.convertedBrief)] = { _id: ids.convertedBrief, clientEmail: 'x@example.invalid', projectName: 'Done', status: 'converted', projectId: ids.project, responses: {} };

    const already = response();
    await clientBriefs.convert({ params: { id: String(ids.convertedBrief) }, body: {} }, already, assert.ifError);
    assert.equal(already.statusCode, 409);

    const noAccount = response();
    store.briefs[String(ids.brief)].clientEmail = 'nobody@example.invalid';
    await clientBriefs.convert({ params: { id: String(ids.brief) }, body: {} }, noAccount, assert.ifError);
    assert.equal(noAccount.statusCode, 422);
    assert.equal(noAccount.body.code, 'CLIENT_ACCOUNT_REQUIRED');

    const visitorOwner = response();
    await clientBriefs.convert({ params: { id: String(ids.brief) }, body: { ownerId: String(ids.visitor) } }, visitorOwner, assert.ifError);
    assert.equal(visitorOwner.statusCode, 422);

    const converted = response();
    await clientBriefs.convert({ params: { id: String(ids.brief) }, body: { ownerId: String(ids.client) } }, converted, assert.ifError);
    assert.equal(converted.statusCode, 201);
    const project = converted.body.data.project;
    assert.equal(String(project.ownerId), String(ids.client));
    assert.equal(String(project.briefId), String(ids.brief));
    assert.equal(project.name, 'Legacy site');
    assert.equal(project.type, 'Website');
    assert.equal(project.summary, 'Rebuild the marketing site.');
    assert.deepEqual(project.integrations, ['Email or messaging']);
    assert.equal(project.budgetRange, '$2,500–$5,000');
    assert.equal(project.targetDate.toISOString(), '2026-09-01T00:00:00.000Z');
    assert.match(project.otherDetails, /Phone: 555-0100/);
    assert.equal(project.status, 'needs_info');
    assert.match(project.clientMessage, /complete the guided project form/);
    assert.equal(converted.body.data.brief.status, 'converted');
    assert.equal(String(converted.body.data.brief.projectId), String(project._id));
});

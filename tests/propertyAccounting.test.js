const assert = require("node:assert/strict");
const { test } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");

function mockModule(name, exports) {
  const filename = require.resolve(name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

// --- in-memory "database" -------------------------------------------------
let nextId = 1;
const oid = () => `id-${nextId++}`;
const db = { vouchers: [], journals: [], payments: [] };
const accountTypes = { 1010: "asset", 1020: "asset", 2010: "liability", 2030: "liability", 4010: "revenue", 4020: "revenue", 5010: "expense" };
const accounts = Object.keys(accountTypes).map((code) => ({ _id: `acc-${code}`, code, name: code, type: accountTypes[code], balance: 0 }));
const tenants = { "tenant-1": { _id: "tenant-1", name: "Ali", email: "ali@example.test", property_id: "prop-1" } };
const properties = { "prop-1": { _id: "prop-1", name: "Villa", owner_id: "owner-1" } };
const users = { "user-tenant": { _id: "user-tenant", email: "ali@example.test", name: "Ali" }, "owner-1": { _id: "owner-1", name: "Owner" } };

const refs = {
  owner_id: () => users, created_by: () => users, property_id: () => properties, tenant_id: () => tenants,
  voucher_id: () => Object.fromEntries(db.vouchers.map((v) => [v._id, v])),
};
const populateRow = (row, fields) => {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(row)), row);
  for (const field of fields) {
    const table = refs[field] && refs[field]();
    if (table && row[field] != null) copy[field] = table[String(row[field])] || { _id: row[field] };
  }
  return copy;
};
const chain = (resolve) => {
  const fields = [];
  const c = {
    populate: (field) => { fields.push(typeof field === "string" ? field : field.path); return c; },
    sort: () => c, select: () => c, session: () => c,
    then: (ok, fail) => Promise.resolve().then(resolve).then((rows) => (Array.isArray(rows) && fields.length ? rows.map((r) => populateRow(r, fields)) : rows)).then(ok, fail),
  };
  return c;
};
const matches = (doc, query) => Object.entries(query || {}).every(([key, cond]) => {
  if (key === "$or") return cond.some((sub) => matches(doc, sub));
  if (cond && typeof cond === "object" && !Array.isArray(cond)) {
    if ("$in" in cond) return cond.$in.map(String).includes(String(doc[key]));
    if ("$nin" in cond) return !cond.$nin.map(String).includes(String(doc[key]));
    if ("$not" in cond) return !cond.$not.test(String(doc[key]));
  }
  return String(doc[key]) === String(cond);
});
const withSave = (doc) => Object.assign(doc, { save: async () => doc });
const collectionModel = (rows, extra = {}) => ({
  create: async (docs) => { const created = (Array.isArray(docs) ? docs : [docs]).map((d) => withSave({ _id: oid(), ...d })); rows.push(...created); return Array.isArray(docs) ? created : created[0]; },
  find: (query) => chain(() => rows.filter((r) => matches(r, query))),
  findOne: async (query) => rows.find((r) => matches(r, query)) || null,
  findById: (id) => chain(() => rows.find((r) => String(r._id) === String(id)) || null),
  ...extra,
});

let identity = { userId: "admin-1", role: "admin" };
mockModule("../propertyManagement/middleware/auth", (req, res, next) => { req.userData = { ...identity }; next(); });
mockModule("../propertyManagement/models/Voucher", collectionModel(db.vouchers));
mockModule("../propertyManagement/models/JournalEntry", collectionModel(db.journals));
mockModule("../propertyManagement/models/Payment", collectionModel(db.payments));
mockModule("../propertyManagement/models/Account", {
  find: () => chain(() => accounts),
  findByIdAndUpdate: (id, update) => chain(() => { const a = accounts.find((x) => x._id === id); a.balance += update.$inc.balance; return a; }),
});
mockModule("../propertyManagement/models/Property", { findById: (id) => chain(() => properties[id] || null), find: () => chain(() => []) });
mockModule("../propertyManagement/models/Tenant", { findById: async (id) => tenants[id] || null, findOne: async (q) => Object.values(tenants).find((t) => t.email === q.email) || null });
mockModule("../propertyManagement/models/User", { findById: async (id) => users[id] || null });
mockModule("../propertyManagement/models/PayoutRequest", { find: () => chain(() => []) });

const files = require("../propertyManagement/services/propertyFiles");
const vouchersRouter = require("../propertyManagement/routes/vouchers");
const paymentsRouter = require("../propertyManagement/routes/payments");
const accountingRouter = require("../propertyManagement/routes/accountingRoutes");

async function serve(fn) {
  const app = express();
  app.use(express.json());
  app.use("/vouchers", vouchersRouter);
  app.use("/payments", paymentsRouter);
  app.use("/accounting", accountingRouter);
  app.use((err, req, res, next) => res.status(400).json({ error: err.message }));
  const server = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test("vouchers, payments and transactions endpoints book double-entry records and store files in S3", async (t) => {
  const originalSession = mongoose.startSession;
  const sessions = { committed: 0, aborted: 0 };
  mongoose.startSession = async () => ({
    startTransaction() {}, async commitTransaction() { sessions.committed++; }, async abortTransaction() { sessions.aborted++; }, endSession() {},
  });
  const originalSend = files.deps.send; const originalSign = files.deps.sign; const originalBucket = process.env.AUTOHUB_S3_BUCKET;
  const originalFlag = process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED;
  process.env.AUTOHUB_S3_BUCKET = "test-bucket";
  const puts = [];
  const heads = [];
  files.deps.send = async (command) => {
    if (command.constructor.name === "HeadObjectCommand") {
      heads.push(command.input.Key);
      return {
        ContentType: command.input.Key.endsWith(".pdf") ? "application/pdf" : "image/jpeg",
        ContentLength: 1024,
        ServerSideEncryption: "AES256",
      };
    }
    puts.push(command.input);
    return {};
  };
  files.deps.sign = async (command) => `https://signed.example.invalid/${command.input.Key}`;
  t.after(() => {
    mongoose.startSession = originalSession; files.deps.send = originalSend; files.deps.sign = originalSign;
    if (originalBucket === undefined) delete process.env.AUTOHUB_S3_BUCKET; else process.env.AUTOHUB_S3_BUCKET = originalBucket;
    if (originalFlag === undefined) delete process.env.PROPERTY_DIRECT_UPLOADS_ENABLED; else process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = originalFlag;
  });

  await serve(async (base) => {
    const json = (method, path, body) => fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });

    const disabledVoucher = await json("POST", "/vouchers", { attachmentKey: "" });
    assert.equal(disabledVoucher.status, 503);
    assert.match((await disabledVoucher.json()).message, /disabled/i);
    const disabledVoucherForm = new FormData();
    disabledVoucherForm.append("attachmentKey", "property-management/vouchers/direct.pdf");
    assert.equal((await fetch(`${base}/vouchers`, { method: "POST", body: disabledVoucherForm })).status, 503);
    assert.equal((await json("POST", "/payments", { proofKey: "" })).status, 503);
    const disabledProof = new FormData();
    disabledProof.append("proofKey", "property-management/payments/direct.jpg");
    disabledProof.append("proofFile", new Blob(["img"], { type: "image/jpeg" }), "proof.jpg");
    const disabledPayment = await fetch(`${base}/payments`, { method: "POST", body: disabledProof });
    assert.equal(disabledPayment.status, 503);
    assert.match((await disabledPayment.json()).message, /disabled/i);
    assert.equal(db.vouchers.length, 0);
    assert.equal(db.payments.length, 0);
    assert.equal(puts.length, 0);

    // --- voucher: rent receipt with commission + VAT, attachment to S3 ------
    const form = new FormData();
    form.append("type", "receipt"); form.append("category", "rent"); form.append("amount", "1150");
    form.append("method", "transfer"); form.append("propertyId", "prop-1"); form.append("tenantId", "tenant-1"); form.append("ownerId", "owner-1");
    form.append("isVatApplicable", "true"); form.append("deductCommission", "true"); form.append("description", "Nov rent");
    form.append("attachment", new Blob([Buffer.from("pdf")], { type: "application/pdf" }), "receipt.pdf");
    const created = await fetch(`${base}/vouchers`, { method: "POST", body: form });
    assert.equal(created.status, 201, await created.text());
    assert.equal(puts.length, 1);
    assert.match(puts[0].Key, /^property-management\/vouchers\/.*\.pdf$/);
    const voucher = db.vouchers[0];
    assert.match(voucher.serial_number, /^REC-/);
    assert.equal(voucher.attachment_url, puts[0].Key);
    assert.equal(voucher.created_by, "admin-1");
    const entries = db.journals.filter((j) => j.voucher_id === voucher._id);
    const debits = entries.reduce((s, e) => s + e.debit, 0); const credits = entries.reduce((s, e) => s + e.credit, 0);
    assert.ok(Math.abs(debits - credits) < 1e-6, "journal must balance");
    assert.equal(entries.find((e) => e.account_id === "acc-1020").debit, 1150);
    assert.ok(entries.some((e) => e.account_id === "acc-4010" && Math.abs(e.credit - 57.5) < 1e-6), "5% commission");
    assert.ok(entries.some((e) => e.account_id === "acc-2030" && Math.abs(e.credit - 150) < 1e-6), "VAT 15% inclusive");
    assert.equal(accounts.find((a) => a.code === "1020").balance, 1150, "bank asset balance increased");
    const balancesAfterReceipt = accounts.map((a) => a.balance);

    // validation + role gate + bad attachment type never reaches S3
    assert.equal((await json("POST", "/vouchers", { type: "bogus", amount: 10 })).status, 400);
    assert.equal((await json("POST", "/vouchers", { type: "payment", amount: -5 })).status, 400);
    const gif = new FormData(); gif.append("type", "payment"); gif.append("amount", "10"); gif.append("method", "cash");
    gif.append("attachment", new Blob([Buffer.from("gif")], { type: "image/gif" }), "x.gif");
    assert.equal((await fetch(`${base}/vouchers`, { method: "POST", body: gif })).status, 400);
    assert.equal(puts.length, 1);
    identity = { userId: "owner-1", role: "owner" };
    assert.equal((await json("POST", "/vouchers", { type: "payment", amount: 10, method: "cash" })).status, 403);

    // list: owner sees own vouchers with signed attachment
    const ownerList = await (await fetch(`${base}/vouchers`)).json();
    assert.equal(ownerList.length, 1);
    assert.equal(ownerList[0].serialNumber, voucher.serial_number);
    assert.equal(ownerList[0].attachmentUrl, `https://signed.example.invalid/${puts[0].Key}`);
    assert.equal(ownerList[0].isVatApplicable, true);
    assert.equal(ownerList[0].isReversed, false);

    // reverse: swapped entries, original flagged, second reversal rejected
    identity = { userId: "admin-1", role: "admin" };
    assert.equal((await json("POST", `/vouchers/${voucher._id}/reverse`, {})).status, 400);
    const reversed = await json("POST", `/vouchers/${voucher._id}/reverse`, { reason: "duplicate" });
    assert.equal(reversed.status, 200, await reversed.text());
    const rev = db.vouchers.find((v) => v.serial_number === `REV-${voucher.serial_number}`);
    assert.ok(rev && rev.is_reversed === true);
    assert.equal(voucher.is_reversed, true);
    const revEntries = db.journals.filter((j) => j.voucher_id === rev._id);
    assert.equal(revEntries.length, entries.length);
    assert.equal(revEntries.find((e) => e.account_id === "acc-1020").credit, 1150);
    assert.ok(accounts.every((a) => Math.abs(a.balance) < 1e-6), "reversal returns every account balance to zero");
    void balancesAfterReceipt;
    assert.equal((await json("POST", `/vouchers/${voucher._id}/reverse`, { reason: "again" })).status, 409);
    assert.equal((await json("POST", `/vouchers/nope/reverse`, { reason: "x" })).status, 404);

    // --- payments: tenant submits pending with proof; admin approves -------
    identity = { userId: "user-tenant", role: "tenant" };
    const proof = new FormData();
    proof.append("amount", "500"); proof.append("method", "bank_transfer"); proof.append("reference", "TRX-1");
    proof.append("proofFile", new Blob([Buffer.from("img")], { type: "image/jpeg" }), "proof.jpg");
    const submitted = await fetch(`${base}/payments`, { method: "POST", body: proof });
    const submittedBody = await submitted.text();
    assert.equal(submitted.status, 201, submittedBody);
    assert.equal(JSON.parse(submittedBody).status, "pending");
    const pending = db.payments[0];
    assert.equal(pending.tenant_id, "tenant-1"); assert.equal(pending.property_id, "prop-1");
    assert.match(pending.proof_url, /^property-management\/payments\/.*\.jpg$/);
    assert.equal(pending.voucher_id, undefined);
    const vouchersBefore = db.vouchers.length;

    // Tenant sees own pending submission plus the (reversed) rent voucher from Accounting; the REV- artifact is hidden.
    const tenantView = await (await fetch(`${base}/payments`)).json();
    assert.equal(tenantView.length, 2);
    assert.deepEqual(tenantView.map((p) => p.status).sort(), ["pending", "reversed"]);
    const pendingRow = tenantView.find((p) => p.status === "pending");
    assert.equal(pendingRow.proofUrl, `https://signed.example.invalid/${pending.proof_url}`);

    assert.equal((await json("PATCH", `/payments/${pending._id}/approve`)).status, 403);
    identity = { userId: "admin-1", role: "admin" };
    const approved = await json("PATCH", `/payments/${pending._id}/approve`);
    assert.equal(approved.status, 200, await approved.text());
    assert.equal(pending.status, "paid");
    assert.equal(db.vouchers.length, vouchersBefore + 1);
    const booked = db.vouchers.find((v) => v._id === pending.voucher_id);
    assert.equal(booked.type, "receipt"); assert.equal(booked.category, "rent"); assert.equal(booked.amount, 500);
    assert.equal(booked.owner_id, "owner-1"); assert.equal(booked.attachment_url, pending.proof_url);
    assert.equal((await json("PATCH", `/payments/${pending._id}/approve`)).status, 409);

    // admin records a paid payment directly: voucher booked at once
    const direct = new FormData();
    direct.append("tenantId", "tenant-1"); direct.append("propertyId", "prop-1"); direct.append("amount", "700"); direct.append("method", "cash"); direct.append("status", "paid");
    assert.equal((await fetch(`${base}/payments`, { method: "POST", body: direct })).status, 201);
    const paidDirect = db.payments[1];
    assert.equal(paidDirect.status, "paid"); assert.ok(paidDirect.voucher_id);
    assert.equal((await json("POST", "/payments", { amount: 0, method: "cash", tenantId: "tenant-1" })).status, 400);

    // merged list: linked vouchers not duplicated, unlinked rent voucher (the reversed one) included
    const adminView = await (await fetch(`${base}/payments`)).json();
    const ids = adminView.map((p) => String(p.id));
    assert.equal(ids.length, new Set(ids).size);
    assert.ok(adminView.some((p) => String(p.voucherId) === String(voucher._id) && p.status === "reversed"));
    assert.equal(adminView.filter((p) => String(p.voucherId) === String(pending.voucher_id)).length, 1);

    // --- transactions ledger -----------------------------------------------
    const ledger = await (await fetch(`${base}/accounting/transactions`)).json();
    assert.equal(ledger.length, db.vouchers.length);
    assert.ok(ledger.every((row) => row.type === "income"));
    assert.ok(ledger.some((row) => row.isReversed));
    identity = { userId: "owner-1", role: "owner" };
    const ownerLedger = await (await fetch(`${base}/accounting/transactions`)).json();
    assert.ok(ownerLedger.length >= 1 && ownerLedger.every((row) => String(row.userId) === "owner-1"));

    // Direct-upload keys are accepted only when bound to the caller and present in S3.
    process.env.PROPERTY_DIRECT_UPLOADS_ENABLED = "true";
    identity = { userId: "admin-1", role: "admin" };
    const voucherKey = "property-management/vouchers/admin-1/0f7d5c9e-6f2b-4a7e-9c1d-2b3a4c5d6e7f.pdf";
    const voucherForm = (attachmentKey) => {
      const form = new FormData();
      form.append("type", "receipt"); form.append("category", "rent"); form.append("amount", "20");
      form.append("method", "cash"); form.append("propertyId", "prop-1");
      form.append("tenantId", "tenant-1"); form.append("ownerId", "owner-1");
      form.append("attachmentKey", attachmentKey);
      return form;
    };
    const voucherCount = db.vouchers.length;
    const foreignVoucher = await fetch(`${base}/vouchers`, {
      method: "POST",
      body: voucherForm("property-management/vouchers/owner-1/0f7d5c9e-6f2b-4a7e-9c1d-2b3a4c5d6e7f.pdf"),
    });
    assert.equal(foreignVoucher.status, 403);
    assert.equal((await fetch(`${base}/vouchers`, { method: "POST", body: voucherForm("property-management/vouchers/direct.pdf") })).status, 400);
    assert.equal(db.vouchers.length, voucherCount);
    assert.equal(heads.length, 0);
    assert.equal((await fetch(`${base}/vouchers`, { method: "POST", body: voucherForm(voucherKey) })).status, 201);
    assert.equal(db.vouchers.at(-1).attachment_url, voucherKey);
    assert.deepEqual(heads, [voucherKey]);

    identity = { userId: "user-tenant", role: "tenant" };
    const proofKey = "property-management/payments/user-tenant/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.jpg";
    const proofForm = (key) => {
      const form = new FormData();
      form.append("amount", "25"); form.append("method", "bank_transfer");
      form.append("proofKey", key);
      return form;
    };
    const paymentCount = db.payments.length;
    const foreignProof = await fetch(`${base}/payments`, {
      method: "POST",
      body: proofForm("property-management/payments/admin-1/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d.jpg"),
    });
    assert.equal(foreignProof.status, 403);
    assert.equal(db.payments.length, paymentCount);
    assert.equal((await fetch(`${base}/payments`, { method: "POST", body: proofForm(proofKey) })).status, 201);
    assert.equal(db.payments.at(-1).proof_url, proofKey);
    assert.deepEqual(heads, [voucherKey, proofKey]);

    assert.equal(sessions.aborted, 3, "reversal twice + approve twice -> 3 aborted (409/404/409)");
    assert.ok(sessions.committed >= 5);
  });
});

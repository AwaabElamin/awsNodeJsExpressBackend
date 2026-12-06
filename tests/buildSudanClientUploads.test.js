const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

test('staged client documents are promoted and read only by authorized users', async t => {
  const { connection } = await import('../buildSudan/connection.js');
  const { User } = await import('../buildSudan/models/User.js');
  const { Application } = await import('../buildSudan/models/Application.js');
  const { clientUploadDeps } = await import('../buildSudan/services/clientUploads.js');
  const { createRouter } = await import('../buildSudan/router.js');
  const originals = {
    readyState: Object.getOwnPropertyDescriptor(connection, 'readyState'),
    findUser: User.findById,
    findUserByQuery: User.findOne,
    updateUser: User.findOneAndUpdate,
    create: Application.create,
    findApplication: Application.findOne,
    send: clientUploadDeps.send,
    sign: clientUploadDeps.sign,
    secret: process.env.BUILDSUDAN_ADMIN_JWT_SECRET,
    enabled: process.env.BUILDSUDAN_CLIENT_UPLOADS_ENABLED,
    legacy: process.env.BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS,
    bucket: process.env.BUILDSUDAN_UPLOAD_BUCKET,
  };
  t.after(() => {
    if (originals.readyState) Object.defineProperty(connection, 'readyState', originals.readyState);
    else delete connection.readyState;
    User.findById = originals.findUser;
    User.findOne = originals.findUserByQuery;
    User.findOneAndUpdate = originals.updateUser;
    Application.create = originals.create;
    Application.findOne = originals.findApplication;
    clientUploadDeps.send = originals.send;
    clientUploadDeps.sign = originals.sign;
    for (const [name, value] of [
      ['BUILDSUDAN_ADMIN_JWT_SECRET', originals.secret],
      ['BUILDSUDAN_CLIENT_UPLOADS_ENABLED', originals.enabled],
      ['BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS', originals.legacy],
      ['BUILDSUDAN_UPLOAD_BUCKET', originals.bucket],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  Object.defineProperty(connection, 'readyState', { configurable: true, value: 1 });
  process.env.BUILDSUDAN_ADMIN_JWT_SECRET = 'test-client-document-secret';
  process.env.BUILDSUDAN_CLIENT_UPLOADS_ENABLED = 'true';
  delete process.env.BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS;
  process.env.BUILDSUDAN_UPLOAD_BUCKET = 'private-test-bucket';
  const ownerId = new mongoose.Types.ObjectId().toString();
  const otherId = new mongoose.Types.ObjectId().toString();
  const engineerId = new mongoose.Types.ObjectId().toString();
  const otherEngineerId = new mongoose.Types.ObjectId().toString();
  const requestId = new mongoose.Types.ObjectId().toString();
  const users = {
    [ownerId]: { _id: ownerId, username: 'owner', role: 'user', emailVerified: true },
    [otherId]: { _id: otherId, username: 'other', role: 'user', emailVerified: true },
    [engineerId]: { _id: engineerId, username: 'engineer', role: 'engineer' },
    [otherEngineerId]: { _id: otherEngineerId, username: 'other-engineer', role: 'engineer' },
  };
  User.findById = id => ({ select: async () => users[String(id)] || null });
  const clientToken = id => jwt.sign({ sub: id, role: 'user' }, process.env.BUILDSUDAN_ADMIN_JWT_SECRET, {
    audience: 'buildsudan-client', expiresIn: '8h'
  });
  const adminToken = jwt.sign({ sub: 'admin', role: 'admin' }, process.env.BUILDSUDAN_ADMIN_JWT_SECRET);
  const engineerToken = jwt.sign({ sub: engineerId, role: 'engineer' }, process.env.BUILDSUDAN_ADMIN_JWT_SECRET);
  const otherEngineerToken = jwt.sign({ sub: otherEngineerId, role: 'engineer' }, process.env.BUILDSUDAN_ADMIN_JWT_SECRET);
  const events = [];
  let created;
  let failCreate = false;
  let failSecondCopy = false;
  let copyCount = 0;
  clientUploadDeps.send = async command => {
    const type = command.constructor.name;
    events.push({ type, input: command.input });
    if (type === 'HeadObjectCommand') {
      return { ContentLength: 5, ContentType: 'application/pdf', ServerSideEncryption: 'AES256', ETag: '"etag"' };
    }
    if (type === 'CopyObjectCommand' && failSecondCopy && ++copyCount === 2) throw new Error('test copy failure');
    return {};
  };
  clientUploadDeps.sign = async command => {
    events.push({ type: command.constructor.name, input: command.input });
    return 'https://private-bucket.example.test/signed';
  };
  Application.create = async data => {
    if (failCreate) throw new Error('test database failure');
    created = { ...data, _id: requestId, assignedEngineerIds: [engineerId] };
    return created;
  };
  Application.findOne = filter => ({
    select: async () => {
      if (!created || String(filter._id) !== requestId) return null;
      if (filter.username && filter.username !== created.username) return null;
      if (filter.assignedEngineerIds && String(filter.assignedEngineerIds) !== engineerId) return null;
      return created;
    },
  });

  const app = express();
  app.use('/buildsudan/api', createRouter());
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = `http://127.0.0.1:${server.address().port}/buildsudan/api`;
  const stagedKey = `buildsudan/staging/${ownerId}/123e4567-e89b-42d3-a456-426614174000`;
  const stagedKey2 = `buildsudan/staging/${ownerId}/123e4567-e89b-42d3-a456-426614174001`;
  const body = {
    username: 'other', fullName: 'Test Owner', email: 'owner@example.test', phone: '123',
    serviceType: 'engineering_assessment', projectTitle: 'Test', summary: 'Test',
    serviceDetails: { attachments: {
      identityDocument: { fileName: 'id.pdf', contentType: 'application/pdf', size: 5, stagedKey },
    } },
  };
  const post = (payload, token = clientToken(ownerId)) => fetch(`${api}/requests/client`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const getAttachment = (role, token) => fetch(`${api}/requests/${role}/${requestId}/attachments/identityDocument`, {
    headers: { authorization: `Bearer ${token}` },
  });

  assert.equal((await post(body)).status, 201);
  assert.equal(created.username, 'owner');
  assert.equal(String(created.attachmentOwnerId), ownerId);
  assert.match(created.serviceDetails.attachments.identityDocument.storageKey,
    new RegExp(`^buildsudan/documents/${ownerId}/`));
  assert.equal(created.serviceDetails.attachments.identityDocument.dataUrl, undefined);
  const copied = events.find(event => event.type === 'CopyObjectCommand');
  assert.equal(copied.input.CopySourceIfMatch, '"etag"');
  assert.equal(copied.input.ServerSideEncryption, 'AES256');
  assert.equal(copied.input.ContentDisposition, 'attachment');

  for (const [role, token] of [['client', clientToken(ownerId)], ['admin', adminToken], ['engineer', engineerToken]]) {
    const response = await getAttachment(role, token);
    assert.equal(response.status, 200, `${role} could not read its attachment`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).data.url, 'https://private-bucket.example.test/signed');
  }
  assert.equal((await getAttachment('client', clientToken(otherId))).status, 404);
  assert.equal((await getAttachment('engineer', otherEngineerToken)).status, 404);
  assert.equal((await getAttachment('admin', clientToken(ownerId))).status, 403);
  const originalOwner = created.attachmentOwnerId;
  created.attachmentOwnerId = otherId;
  assert.equal((await getAttachment('client', clientToken(ownerId))).status, 404);
  created.attachmentOwnerId = originalOwner;
  const originalKey = created.serviceDetails.attachments.identityDocument.storageKey;
  created.serviceDetails.attachments.identityDocument.storageKey =
    `buildsudan/documents/${otherId}/123e4567-e89b-42d3-a456-426614174000`;
  assert.equal((await getAttachment('admin', adminToken)).status, 500);
  created.serviceDetails.attachments.identityDocument.storageKey = originalKey;
  const savedApplication = created;
  const legacy = await fetch(`${api}/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, attachmentOwnerId: ownerId }),
  });
  assert.equal(legacy.status, 201);
  assert.equal(created.attachmentOwnerId, undefined);
  created = savedApplication;

  const profileUser = {
    ...users[ownerId], firstName: 'Test', lastName: 'Owner', phone: '123',
    email: 'owner@example.test', currentAddressLine: 'Street', currentCity: 'City',
    currentCountry: 'Country', sudanState: 'State',
  };
  let profileFilter;
  let updateFilter;
  User.findOne = async filter => { profileFilter = filter; return profileUser; };
  User.findOneAndUpdate = async (filter, update) => {
    updateFilter = filter;
    return { ...profileUser, ...update };
  };
  const profileUrl = `${api}/settings/client/profile`;
  const profileBody = JSON.stringify({ username: 'other', firstName: 'Updated' });
  assert.equal((await fetch(profileUrl, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: profileBody,
  })).status, 401);
  const profileResponse = await fetch(profileUrl, {
    method: 'PUT',
    headers: { authorization: `Bearer ${clientToken(ownerId)}`, 'content-type': 'application/json' },
    body: profileBody,
  });
  assert.equal(profileResponse.status, 200);
  assert.deepEqual(profileFilter, { _id: ownerId, role: 'user' });
  assert.deepEqual(updateFilter, { _id: ownerId, role: 'user' });
  assert.equal((await profileResponse.json()).data.username, 'owner');
  process.env.BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS = 'false';
  for (const [path, method] of [
    ['/requests', 'GET'], ['/requests', 'POST'], ['/requests/requests', 'GET'],
    ['/applications', 'GET'], ['/applications/requests', 'POST'], ['/settings/public/profile', 'PUT'],
  ]) {
    assert.equal((await fetch(`${api}${path}`, { method })).status, 410, `${method} ${path}`);
  }
  assert.equal((await getAttachment('client', clientToken(ownerId))).status, 200);

  const otherUpload = structuredClone(body);
  otherUpload.serviceDetails.attachments.identityDocument.stagedKey =
    `buildsudan/staging/${otherId}/123e4567-e89b-42d3-a456-426614174000`;
  assert.equal((await post(otherUpload)).status, 400);
  const wrongSize = structuredClone(body);
  wrongSize.serviceDetails.attachments.identityDocument.size = 6;
  assert.equal((await post(wrongSize)).status, 400);
  const duplicate = structuredClone(body);
  duplicate.serviceDetails.attachments.accessAuthorization =
    { ...duplicate.serviceDetails.attachments.identityDocument };
  assert.equal((await post(duplicate)).status, 400);

  events.length = 0;
  failCreate = true;
  assert.equal((await post(body)).status, 500);
  assert.equal(events.filter(event => event.type === 'DeleteObjectCommand').length, 0);
  failCreate = false;
  events.length = 0;
  failSecondCopy = true;
  copyCount = 0;
  const twoFiles = structuredClone(body);
  twoFiles.serviceDetails.attachments.accessAuthorization = {
    fileName: 'authorization.pdf', contentType: 'application/pdf', size: 5, stagedKey: stagedKey2,
  };
  assert.equal((await post(twoFiles)).status, 500);
  assert.equal(events.filter(event => event.type === 'DeleteObjectCommand').length, 1);
});

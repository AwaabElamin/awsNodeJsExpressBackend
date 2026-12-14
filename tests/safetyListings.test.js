const assert = require('node:assert/strict');
const { test } = require('node:test');

const calls = [];
const chain = {
    select() { return this; },
    sort() { return this; },
    lean() { return this; },
    exec: async () => null
};
const fakeModel = {
    find: filter => { calls.push({ method: 'find', filter }); return chain; },
    findOne: filter => { calls.push({ method: 'findOne', filter }); return chain; },
    findByIdAndUpdate: (id, update, options) => { calls.push({ method: 'hide', id, update, options }); return chain; }
};
const db = require('../lib/db');
db.getModel = () => fakeModel;
const cars = require('../models/autoUsedCar');
const products = require('../models/groceryProduct');

test('hidden listings are excluded from public listings and new contact targets on both marketplaces', async () => {
    for (const [store, list] of [[cars, 'getPublicCars'], [products, 'getPublicProducts']]) {
        calls.length = 0;
        await store[list]();
        await store.getContactTarget('listing-id');
        assert.deepEqual(calls[0].filter, { moderationHidden: { $ne: true } });
        assert.deepEqual(calls[1].filter, { _id: 'listing-id', moderationHidden: { $ne: true } });
        const session = {};
        await store.hideByIdAdmin('listing-id', session);
        assert.deepEqual(calls[2].update, { $set: { moderationHidden: true } });
        assert.equal(calls[2].options.session, session);
    }
});

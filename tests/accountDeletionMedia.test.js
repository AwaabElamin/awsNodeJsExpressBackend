const assert = require('node:assert/strict');
const { test } = require('node:test');
const filename = require.resolve('@aws-sdk/client-s3');
const calls = [];
let respond;
class Command {
    constructor(input) { this.input = input; }
}
class ListObjectsV2Command extends Command {}
class DeleteObjectsCommand extends Command {}
require.cache[filename] = {
    id: filename, filename, loaded: true,
    exports: {
        S3Client: class { async send(command) { calls.push(command); return respond(command); } },
        ListObjectsV2Command, DeleteObjectsCommand
    }
};
const { deleteAccountMedia } = require('../lib/accountDeletionMedia');
const owner = '0123456789abcdef01234567';

test('account media deletion paginates only the exact owner prefix', async () => {
    process.env.AUTOHUB_S3_BUCKET = 'test-bucket';
    calls.length = 0;
    respond = (command) => command instanceof DeleteObjectsCommand ? {} :
        command.input.ContinuationToken ? { Contents: [{ Key: `autohub/${owner}/groceries/b.png` }] } :
            { Contents: [{ Key: `autohub/${owner}/a.png` }], IsTruncated: true, NextContinuationToken: 'next' };
    await deleteAccountMedia([owner, owner]);
    assert.equal(calls.length, 4);
    assert.equal(calls[0].input.Prefix, `autohub/${owner}/`);
    assert.equal(calls[2].input.ContinuationToken, 'next');
    assert.deepEqual(calls[3].input.Delete.Objects, [{ Key: `autohub/${owner}/groceries/b.png` }]);
});

test('account media deletion rejects foreign keys and partial provider failures', async () => {
    calls.length = 0;
    respond = () => ({ Contents: [{ Key: 'another-owner/photo.png' }] });
    await assert.rejects(deleteAccountMedia([owner]), /Unexpected account media key/);
    assert.equal(calls.length, 1);
    respond = (command) => command instanceof DeleteObjectsCommand ?
        { Errors: [{ Code: 'AccessDenied' }] } : { Contents: [{ Key: `autohub/${owner}/a.png` }] };
    await assert.rejects(deleteAccountMedia([owner]), /Account media deletion failed/);
});

test('account media deletion rejects missing configuration and unsafe owners', async () => {
    delete process.env.AUTOHUB_S3_BUCKET;
    await assert.rejects(deleteAccountMedia([owner]), /AUTOHUB_S3_BUCKET/);
    process.env.AUTOHUB_S3_BUCKET = 'test-bucket';
    calls.length = 0;
    await assert.rejects(deleteAccountMedia(['../']), /Invalid account media owner/);
    assert.equal(calls.length, 0);
});

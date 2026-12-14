const { S3Client, ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');

const s3 = new S3Client({ region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1' });

async function deleteAccountMedia(ownerIds) {
    const bucket = process.env.AUTOHUB_S3_BUCKET;
    if (!bucket) throw new Error('AUTOHUB_S3_BUCKET is required to delete account media.');
    for (const ownerId of new Set(ownerIds.map(String))) {
        if (!/^[a-f\d]{24}$/i.test(ownerId)) throw new Error('Invalid account media owner.');
        const prefix = `autohub/${ownerId}/`;
        let continuationToken;
        do {
            const page = await s3.send(new ListObjectsV2Command({
                Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken
            }));
            const objects = (page.Contents || []).map(({ Key }) => {
                if (typeof Key !== 'string' || !Key.startsWith(prefix)) throw new Error('Unexpected account media key.');
                return { Key };
            });
            if (objects.length) {
                const deleted = await s3.send(new DeleteObjectsCommand({
                    Bucket: bucket, Delete: { Objects: objects }
                }));
                if (deleted.Errors?.length) throw new Error('Account media deletion failed.');
            }
            if (page.IsTruncated && !page.NextContinuationToken) throw new Error('Incomplete account media listing.');
            continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (continuationToken);
    }
}

module.exports = { deleteAccountMedia };

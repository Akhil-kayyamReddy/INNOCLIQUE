// Object storage: S3 (SSE-KMS) when S3_BUCKET is set, otherwise ./storage on disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

let s3 = null;
async function s3Client() {
  if (!s3) {
    const { S3Client } = await import('@aws-sdk/client-s3');
    s3 = new S3Client({ region: config.storage.s3Region });
  }
  return s3;
}

const safeKey = (key) => key.split('/').map((p) => p.replace(/[^a-zA-Z0-9._-]/g, '_')).join('/');

/** Stores bytes; returns { bucket, key, size }. */
export async function putObject(key, body, contentType = 'application/octet-stream') {
  const k = safeKey(key);
  if (config.storage.driver === 's3') {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    await (await s3Client()).send(new PutObjectCommand({
      Bucket: config.storage.s3Bucket, Key: k, Body: body, ContentType: contentType,
      ...(config.storage.kmsKeyId ? { ServerSideEncryption: 'aws:kms', SSEKMSKeyId: config.storage.kmsKeyId } : {})
    }));
    return { bucket: config.storage.s3Bucket, key: k, size: body.length, kmsKeyId: config.storage.kmsKeyId || null };
  }
  const file = path.join(config.storage.localDir, k);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
  return { bucket: 'local', key: k, size: body.length, kmsKeyId: null };
}

export async function getObject(bucket, key) {
  if (bucket !== 'local') {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const r = await (await s3Client()).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await r.Body.transformToByteArray());
  }
  const file = path.join(config.storage.localDir, safeKey(key));
  if (!file.startsWith(config.storage.localDir)) throw new Error('Invalid key');
  return fs.readFile(file);
}

export async function deleteObject(bucket, key) {
  if (bucket !== 'local') {
    const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
    await (await s3Client()).send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    return;
  }
  await fs.rm(path.join(config.storage.localDir, safeKey(key)), { force: true });
}

// A successful delete must also remove the current readable object. On versioned
// buckets noncurrent versions are handled by the deployment's lifecycle policy.
export async function deleteAndVerifyObject(bucket, key) {
  await deleteObject(bucket, key);
  if (bucket === 'local') {
    try { await fs.stat(path.join(config.storage.localDir, safeKey(key))); }
    catch (err) { if (err.code === 'ENOENT') return; throw err; }
  } else {
    const { HeadObjectCommand } = await import('@aws-sdk/client-s3');
    try { await (await s3Client()).send(new HeadObjectCommand({Bucket:bucket,Key:key})); }
    catch (err) { if (err.$metadata?.httpStatusCode === 404) return; throw err; }
  }
  throw new Error('Unable to confirm storage deletion');
}

const { createReadStream } = require("node:fs");
const env = require("../config/env");
const { AppError, notFound } = require("../utils/errors");

function createAttachmentStorage(config = env, client = null, sdk = null) {
  let s3 = client;

  function getSdk() {
    return sdk ?? require("@aws-sdk/client-s3");
  }

  function getClient() {
    if (!config.S3_BUCKET) {
      throw new AppError(
        503,
        "File uploads are unavailable until S3-compatible storage is configured.",
        "ATTACHMENT_STORAGE_UNAVAILABLE",
      );
    }
    if (!s3) {
      const { S3Client } = getSdk();
      s3 = new S3Client({
        region: config.S3_REGION,
        ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
        forcePathStyle: config.S3_FORCE_PATH_STYLE,
        ...(config.S3_ACCESS_KEY_ID
          ? {
              credentials: {
                accessKeyId: config.S3_ACCESS_KEY_ID,
                secretAccessKey: config.S3_SECRET_ACCESS_KEY,
              },
            }
          : {}),
      });
    }
    return s3;
  }

  function createKey(institutionId, attachmentId) {
    return `${institutionId}/ticket-attachments/${attachmentId}`;
  }

  function assertTenantKey(institutionId, key) {
    if (typeof key !== "string" || !key.startsWith(`${institutionId}/ticket-attachments/`)) {
      throw notFound("Attachment not found");
    }
  }

  async function putFile({ institutionId, key, path, size, mimetype }) {
    assertTenantKey(institutionId, key);
    const client = getClient();
    const { PutObjectCommand } = getSdk();
    await client.send(
      new PutObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
        Body: createReadStream(path),
        ContentLength: size,
        ContentType: mimetype,
      }),
    );
  }

  async function getFileStream(institutionId, key) {
    assertTenantKey(institutionId, key);
    const client = getClient();
    const { GetObjectCommand } = getSdk();
    const result = await client.send(new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: key }));
    if (!result.Body) throw notFound("Attachment file not found");
    return result.Body;
  }

  async function deleteFile(institutionId, key) {
    assertTenantKey(institutionId, key);
    const client = getClient();
    const { DeleteObjectCommand } = getSdk();
    await client.send(new DeleteObjectCommand({ Bucket: config.S3_BUCKET, Key: key }));
  }

  return { createKey, putFile, getFileStream, deleteFile };
}

module.exports = { ...createAttachmentStorage(), createAttachmentStorage };

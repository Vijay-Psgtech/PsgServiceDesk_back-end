const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");
const { createAttachmentStorage } = require("../src/services/attachment-storage.service");
const { detectAllowedFileType } = require("../src/utils/file-signature");

class TestCommand {
  constructor(input) {
    this.input = input;
  }
}

class PutObjectCommand extends TestCommand {}
class GetObjectCommand extends TestCommand {}
class DeleteObjectCommand extends TestCommand {}

const fakeSdk = { PutObjectCommand, GetObjectCommand, DeleteObjectCommand };

test("attachment type is determined from file bytes", async () => {
  const temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), `service-desk-upload-test-${process.pid}-`),
  );
  const pngPath = path.join(temporaryDirectory, "image");
  const jpegPath = path.join(temporaryDirectory, "photo");
  const pdfPath = path.join(temporaryDirectory, "document");
  const invalidPath = path.join(temporaryDirectory, "invalid");

  try {
    await writeFile(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
    await writeFile(jpegPath, Buffer.from([0xff, 0xd8, 0xff, 0x00]));
    await writeFile(pdfPath, Buffer.from("%PDF-1.7\n"));
    await writeFile(invalidPath, Buffer.from("not an attachment"));

    assert.equal(await detectAllowedFileType(pngPath), "image/png");
    assert.equal(await detectAllowedFileType(jpegPath), "image/jpeg");
    assert.equal(await detectAllowedFileType(pdfPath), "application/pdf");
    await assert.rejects(
      detectAllowedFileType(invalidPath),
      (error) => error.status === 400 && error.message.includes("Only PNG, JPG, or PDF"),
    );
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("attachments stream to tenant-prefixed object keys and reject cross-tenant access", async () => {
  const commands = [];
  const client = {
    async send(command) {
      commands.push(command);
      if (command instanceof GetObjectCommand) {
        return { Body: Readable.from([Buffer.from("stored file")]) };
      }
      return {};
    },
  };
  const storage = createAttachmentStorage(
    {
      S3_BUCKET: "attachments",
      S3_REGION: "us-east-1",
      S3_FORCE_PATH_STYLE: true,
    },
    client,
    fakeSdk,
  );
  const temporaryDirectory = await mkdtemp(
    path.join(os.tmpdir(), `service-desk-upload-test-${process.pid}-`),
  );
  const filePath = path.join(temporaryDirectory, "source");
  await writeFile(filePath, "streamed content");

  try {
    const key = storage.createKey("tenant-a", 23);
    await storage.putFile({
      institutionId: "tenant-a",
      key,
      path: filePath,
      size: 16,
      mimetype: "application/pdf",
    });
    const putCommand = commands[0];
    assert.ok(putCommand instanceof PutObjectCommand);
    assert.equal(putCommand.input.Key, "tenant-a/ticket-attachments/23");
    assert.equal(putCommand.input.ContentLength, 16);
    const chunks = [];
    for await (const chunk of putCommand.input.Body) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), "streamed content");

    await assert.rejects(storage.getFileStream("tenant-b", key), (error) => error.status === 404);
    const stream = await storage.getFileStream("tenant-a", key);
    const storedChunks = [];
    for await (const chunk of stream) storedChunks.push(chunk);
    assert.equal(Buffer.concat(storedChunks).toString(), "stored file");
    await storage.deleteFile("tenant-a", key);
    assert.ok(commands[2] instanceof DeleteObjectCommand);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("uploads fail explicitly when object storage is not configured", async () => {
  const storage = createAttachmentStorage({
    S3_BUCKET: undefined,
  });

  await assert.rejects(
    storage.putFile({
      institutionId: "tenant-a",
      key: "tenant-a/ticket-attachments/1",
      path: "unused",
      size: 1,
      mimetype: "image/png",
    }),
    (error) => error.status === 503 && error.code === "ATTACHMENT_STORAGE_UNAVAILABLE",
  );
});

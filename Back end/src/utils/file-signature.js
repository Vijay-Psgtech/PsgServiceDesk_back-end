const { open } = require("node:fs/promises");
const { badRequest } = require("./errors");

const signatures = [
  {
    mimetype: "image/png",
    matches: (header) =>
      header.length >= 8 &&
      header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
  },
  {
    mimetype: "image/jpeg",
    matches: (header) =>
      header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff,
  },
  {
    mimetype: "application/pdf",
    matches: (header) => header.subarray(0, 5).toString("ascii") === "%PDF-",
  },
];

async function detectAllowedFileType(path) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    const content = header.subarray(0, bytesRead);
    const detected = signatures.find(({ matches }) => matches(content));
    if (!detected) {
      throw badRequest("Only PNG, JPG, or PDF attachments are allowed");
    }
    return detected.mimetype;
  } finally {
    await file.close();
  }
}

module.exports = { detectAllowedFileType };

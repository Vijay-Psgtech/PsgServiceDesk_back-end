const { randomUUID } = require("node:crypto");
const { rm, mkdir } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const multer = require("multer");
const { detectAllowedFileType } = require("../utils/file-signature");

const temporaryDirectory = path.join(os.tmpdir(), "service-desk-uploads");
const parser = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      mkdir(temporaryDirectory, { recursive: true })
        .then(() => callback(null, temporaryDirectory))
        .catch(callback);
    },
    filename: (_req, _file, callback) => callback(null, randomUUID()),
  }),
  limits: { files: 5, fileSize: 5 * 1024 * 1024 },
});

function registerCleanup(req, res) {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    const files = req.files ?? [];
    void Promise.allSettled(files.map(({ path: filePath }) => rm(filePath, { force: true }))).then(
      (results) => {
        for (const result of results) {
          if (result.status === "rejected") {
            console.error("Could not remove a temporary attachment file:", result.reason);
          }
        }
      },
    );
  };
  req.once("aborted", cleanup);
  res.once("finish", cleanup);
}

function array(field, maxCount) {
  const parseFiles = parser.array(field, maxCount);
  return (req, res, next) => {
    parseFiles(req, res, (error) => {
      registerCleanup(req, res);
      next(error);
    });
  };
}

function verifyContent(req, _res, next) {
  Promise.all(
    (req.files ?? []).map(async (file) => {
      file.mimetype = await detectAllowedFileType(file.path);
    }),
  ).then(() => next(), next);
}

module.exports = { array, verifyContent };

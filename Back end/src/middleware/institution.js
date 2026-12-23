const env = require("../config/env");
const { withInstitution } = require("../db");
const { badRequest } = require("../utils/errors");

function requireInstitution(req, _res, next) {
  const requestedId = req.get("x-institution-id");
  const institution =
    env.institutions.find(({ id }) => id === requestedId) ??
    (!requestedId && env.institutions.length === 1
      ? env.institutions[0]
      : null);

  if (!institution) {
    return next(
      badRequest(
        requestedId
          ? "Select a valid institution"
          : "Select an institution before signing in",
      ),   
    );
  }

  req.institution = institution;
  const authorization = req.get("authorization") || "";
  if (
    !authorization.startsWith("Bearer ") &&    
    req.path !== "/auth/login" &&
    req.path !== "/auth/forgot-password"
  ) {
    return next();
  }
  return withInstitution(institution.id, () => next()).catch(next);
}

module.exports = { requireInstitution };

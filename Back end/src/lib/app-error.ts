import type { FieldError } from "@servicedesk/shared";

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly fieldErrors?: FieldError[],
  ) {
    super(message);
    this.name = new.target.name;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class BadRequest extends AppError {
  constructor(message = "Bad request.", fieldErrors?: FieldError[]) {
    super(400, "BAD_REQUEST", message, fieldErrors);
  }
}

export class Unauthorized extends AppError {
  constructor(message = "Authentication is required.") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class Forbidden extends AppError {
  constructor(message = "You are not allowed to perform this action.") {
    super(403, "FORBIDDEN", message);
  }
}

export class NotFound extends AppError {
  constructor(message = "Resource not found.") {
    super(404, "NOT_FOUND", message);
  }
}

export class Conflict extends AppError {
  constructor(message = "The request conflicts with the current resource state.") {
    super(409, "CONFLICT", message);
  }
}

export class UnprocessableEntity extends AppError {
  constructor(message = "The request could not be processed.", fieldErrors?: FieldError[]) {
    super(422, "UNPROCESSABLE_ENTITY", message, fieldErrors);
  }
}

export class TooManyRequests extends AppError {
  constructor(message = "Too many requests. Please try again later.") {
    super(429, "TOO_MANY_REQUESTS", message);
  }
}

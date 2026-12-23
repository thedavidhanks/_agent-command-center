// Errors that the git and task services raise. The routes map each one to an
// HTTP status code.

/** Bad user input, such as a ref that starts with "-". Maps to 400. */
export class InvalidInputError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

/** A missing project, task, ref, or path. Maps to 404. */
export class NotFoundError extends Error {
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** A request that the current state forbids, such as removing a dirty worktree. Maps to 409. */
export class ConflictError extends Error {
  readonly status = 409;
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** A dependency that is not ready, such as a runtime that can't run gh yet. Maps to 503. */
export class UnavailableError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = 'UnavailableError';
  }
}

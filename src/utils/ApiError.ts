/** Application-level error carrying an HTTP status code and optional details. */
export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly details?: unknown;
  /** A stable name the app can act on (e.g. ADDRESS_PROOF_REQUIRED), unlike the message. */
  public readonly code?: string;
  public readonly isOperational: boolean;

  constructor(statusCode: number, message: string, details?: unknown, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.code = code;
    this.isOperational = true;
    Object.setPrototypeOf(this, ApiError.prototype);
  }

  static badRequest(msg = "That didn't work. Please check it and try again.", details?: unknown) {
    return new ApiError(400, msg, details);
  }
  static unauthorized(msg = 'Please log in again.') {
    return new ApiError(401, msg);
  }
  static forbidden(msg = "You don't have access to this.") {
    return new ApiError(403, msg);
  }
  static notFound(msg = "This isn't available any more.") {
    return new ApiError(404, msg);
  }
  static conflict(msg = 'That already exists.', details?: unknown) {
    return new ApiError(409, msg, details);
  }
  static internal(msg = 'Something went wrong on our side. Please try again in a minute.') {
    return new ApiError(500, msg);
  }
}

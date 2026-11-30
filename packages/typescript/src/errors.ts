import type { JsonObject } from "./types.js";

export class VodooError extends Error {
  override readonly name: string = "VodooError";
}

export class ConfigurationError extends VodooError {
  override readonly name = "ConfigurationError";
}

export class AuthenticationError extends VodooError {
  override readonly name = "AuthenticationError";
}

export class RecordOperationError extends VodooError {
  override readonly name = "RecordOperationError";
}

export class RecordNotFoundError extends VodooError {
  override readonly name = "RecordNotFoundError";

  constructor(
    readonly model: string,
    readonly recordId: number,
  ) {
    super(`Record ${recordId} not found in ${model}`);
  }
}

/**
 * Odoo answered the request with an error. Odoo normally rolls back the
 * transaction of the call. Exception: when a post-commit hook of Odoo fails
 * after `COMMIT`, Odoo reports the error although the data is committed.
 * Vodoo cannot detect this case. A broken database connection is reported as
 * {@link UncertainOutcomeError} (`commit_unknown`) instead.
 */
export class TransportError extends VodooError {
  override readonly name: string = "TransportError";

  constructor(
    message: string,
    readonly code = -1,
    readonly data: JsonObject = {},
  ) {
    super(`[${code}] ${message}`);
  }
}

export class OdooUserError extends TransportError {
  override readonly name: string = "OdooUserError";
}

export class OdooAccessDeniedError extends OdooUserError {
  override readonly name = "OdooAccessDeniedError";
}

export class OdooAccessError extends OdooUserError {
  override readonly name = "OdooAccessError";
}

export class OdooMissingError extends OdooUserError {
  override readonly name = "OdooMissingError";
}

export class OdooValidationError extends OdooUserError {
  override readonly name = "OdooValidationError";
}

/** Why the outcome of a request is unknown. */
export type UncertainOutcomeReason =
  /** The request timed out or was aborted. */
  | "timeout"
  /** `fetch` failed, or the response body could not be read. */
  | "network"
  /** A non-2xx response without an Odoo JSON error body (for example a proxy 502). */
  | "http_status"
  /** A 2xx response whose body is not a valid Odoo response. */
  | "invalid_response"
  /**
   * Odoo answered with `psycopg2.OperationalError`,
   * `psycopg2.InterfaceError`, `psycopg2.errors.AdminShutdown`, or
   * `psycopg2.errors.CrashShutdown`: its database connection broke,
   * possibly during `COMMIT`.
   */
  | "commit_unknown";

/**
 * The request may or may not have been applied by Odoo.
 *
 * Vodoo did not receive a definite Odoo answer for the request: the request
 * timed out, the network failed, a proxy or gateway answered instead of Odoo
 * (including a redirect, which Vodoo never follows), the body could not be
 * parsed, or Odoo lost its database connection. A write can have been
 * committed. Read the affected records before you send the write again.
 *
 * Compare {@link TransportError}: Odoo answered with an error.
 *
 * Vodoo retries only allowlisted read methods after a {@link NetworkError}. It
 * never retries a write.
 */
export class UncertainOutcomeError extends VodooError {
  override readonly name: string = "UncertainOutcomeError";

  constructor(
    message: string,
    readonly reason: UncertainOutcomeReason,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Timeout, abort, fetch failure, or failure to read the response body. */
export class NetworkError extends UncertainOutcomeError {
  override readonly name = "NetworkError";

  constructor(
    message: string,
    options?: ErrorOptions,
    reason: "timeout" | "network" = "network",
  ) {
    super(message, reason, options);
  }
}

/**
 * A non-2xx HTTP response without an Odoo JSON error body, including a 3xx
 * redirect. Legacy JSON-RPC raises it for every non-2xx response.
 */
export class HttpStatusError extends UncertainOutcomeError {
  override readonly name = "HttpStatusError";

  constructor(
    readonly status: number,
    readonly statusText: string,
  ) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ""}`, "http_status");
  }
}

const exceptionClasses: Readonly<Record<string, typeof TransportError>> = {
  "odoo.exceptions.UserError": OdooUserError,
  "odoo.exceptions.AccessDenied": OdooAccessDeniedError,
  "odoo.exceptions.AccessError": OdooAccessError,
  "odoo.exceptions.MissingError": OdooMissingError,
  "odoo.exceptions.ValidationError": OdooValidationError,
};

export function transportErrorFromData(
  message: string,
  code = -1,
  data: JsonObject | null = null,
): TransportError {
  const exceptionName = typeof data?.name === "string" ? data.name : "";
  const ErrorClass = exceptionClasses[exceptionName] ?? TransportError;
  return new ErrorClass(message, code, data ?? {});
}

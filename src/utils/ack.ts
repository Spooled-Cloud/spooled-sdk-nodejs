/**
 * Answers to a repeated ack
 *
 * `complete` and `fail` are fenced by the lease: the server carries out one and
 * refuses the rest. When the answer to the first request got lost, the refusal
 * of the second is the proof that the first one worked.
 */

import {
  NetworkError,
  ServerError,
  SpooledError,
  TimeoutError,
  UnsupportedOperationError,
} from "../errors.js";
import { isForeign } from "./api-answer.js";

/** Code of the error for a success that cannot be read, or is a web page. */
export const INVALID_RESPONSE = "INVALID_RESPONSE";

/** What the errors of Node.js say about a connection that was never made. */
interface SystemError extends Error {
  code?: string;
  syscall?: string;
  /** One for every address that was tried. */
  errors?: SystemError[];
}

/** The connection was never made, so nothing was sent. Only Node.js tells. */
function neverConnected(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const { code, syscall, errors } = cause as SystemError;
  return (
    code === "ECONNREFUSED" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    syscall === "connect" ||
    syscall === "getaddrinfo" ||
    (!!errors?.length && errors.every(neverConnected)) ||
    neverConnected(cause.cause)
  );
}

/**
 * Whether the server may have carried out a request that ended like this: it was
 * sent, and no usable answer came back. A success that cannot be read may have
 * been cut short on the way. After a 429 or a refused connection it cannot have,
 * so a refusal of the next attempt says nothing about this one.
 */
export function mayHaveArrived(error: unknown): boolean {
  return (
    (error instanceof NetworkError && !neverConnected(error.cause)) ||
    error instanceof TimeoutError ||
    error instanceof ServerError ||
    (error instanceof SpooledError &&
      (error.statusCode === 408 || error.code === INVALID_RESPONSE))
  );
}

/**
 * The answer came from something in front of the API, or it cannot be read: it
 * decides nothing.
 */
export function isNoVerdict(error: unknown): boolean {
  return (
    isForeign(error) ||
    (error instanceof SpooledError && error.code === INVALID_RESPONSE)
  );
}

/** An answer of the API itself, which knows about the job. */
export function isVerdict(error: unknown): error is SpooledError {
  return error instanceof SpooledError && !isNoVerdict(error);
}

/**
 * This worker's completion is already recorded. A completed job keeps its
 * worker, so nobody else gets this answer.
 */
export function isAlreadyCompleted(error: unknown): boolean {
  return (
    isVerdict(error) &&
    error.statusCode === 409 &&
    /\balready completed\b/i.test(error.message)
  );
}

/**
 * This worker's failure is already recorded. Recording it takes the job away
 * from the worker (it waits for its retry, or is dead-lettered), so the answer
 * is the one for a job the worker does not hold: 404 from older servers, 409
 * `LEASE_EXPIRED` from newer ones.
 */
export function isAlreadyFailed(error: unknown): boolean {
  return (
    isLeaseLost(error) ||
    (isVerdict(error) &&
      error.statusCode === 409 &&
      /\balready (failed|deadletter)/i.test(error.message))
  );
}

/** The API says that there is no such thing. */
export function isNotFound(error: unknown): boolean {
  return (
    isVerdict(error) &&
    error.statusCode === 404 &&
    error.code.toUpperCase() === "NOT_FOUND"
  );
}

/** 409 `LEASE_EXPIRED`: the lease ran out, or the job was given back. */
export function isLeaseExpired(error: unknown): boolean {
  return (
    isVerdict(error) &&
    error.statusCode === 409 &&
    error.code.toUpperCase() === "LEASE_EXPIRED"
  );
}

/**
 * The server has no way to give a job back (API before 0.1.134): a 404 that is
 * not its answer about a job, "Resource not found".
 */
export function cannotRelease(error: unknown): boolean {
  return (
    error instanceof SpooledError &&
    error.statusCode === 404 &&
    !/\b(job|resource) not found\b/i.test(error.message)
  );
}

/**
 * The worker does not hold the job any more.
 *
 * 409 `LEASE_EXPIRED`: the lease ran out or belongs to a newer claim. The gRPC
 * client maps the same loss onto it. 404: what older servers answer once the job
 * went back to the queue or to another worker.
 */
export function isLeaseLost(error: unknown): boolean {
  return isNotFound(error) || isLeaseExpired(error);
}

/**
 * The job is over, whoever ended it: nothing is left to renew. Later answers of
 * a heartbeat cannot be better than this one.
 */
export function isJobFinished(error: unknown): boolean {
  return (
    isVerdict(error) &&
    error.statusCode === 409 &&
    /\bjob is already\b/i.test(error.message)
  );
}

/**
 * The server could not be reached or asked to come back: the same request may
 * well succeed later. An answer that is not the API's (the 404 page of a proxy
 * while the API restarts) counts as "not reached", whatever its status, and so
 * does a success that cannot be read. Only a 413 does not: what is too large for
 * a proxy stays too large.
 */
export function isUnreachable(error: unknown): boolean {
  if (!(error instanceof SpooledError)) {
    return false;
  }
  const { statusCode } = error;
  return (
    (isNoVerdict(error) && statusCode !== 413) ||
    (statusCode === 0 && !(error instanceof UnsupportedOperationError)) ||
    statusCode === 408 ||
    statusCode === 429 ||
    // 502 to 504, and the 52x of a CDN in front of the API. A 500 is an answer.
    statusCode > 501
  );
}

export class ServiceError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(code, message, details) {
  return new ServiceError(400, code, message, details);
}

export function unauthorized(message = '需要身份信息') {
  return new ServiceError(401, 'unauthorized', message);
}

export function forbidden(message = '没有访问权限') {
  return new ServiceError(403, 'forbidden', message);
}

export function notFound(code, message) {
  return new ServiceError(404, code, message);
}

export function conflict(code, message, details) {
  return new ServiceError(409, code, message, details);
}

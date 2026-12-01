export class RequestError extends Error {
  constructor(
    readonly status: 400 | 401 | 404 | 422 | 502,
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

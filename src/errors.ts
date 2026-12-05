export class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

export class ConflictError extends HttpError {
  constructor(message = "The requested seats are no longer available") { super(409, message); }
}

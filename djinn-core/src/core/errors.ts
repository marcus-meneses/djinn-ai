export class DjinnError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 500,
    public readonly sessionId?: string,
  ) {
    super(message);
    this.name = 'DjinnError';
  }
}


export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const notFound = (what = "Не знайдено") => new AppError(404, "NOT_FOUND", what);
export const forbidden = () => new AppError(403, "FORBIDDEN", "Недостатньо прав");
export const unauthorized = () => new AppError(401, "UNAUTHORIZED", "Потрібно увійти");
export const badRequest = (message: string, details?: Record<string, unknown>) => new AppError(400, "BAD_REQUEST", message, details);
export const conflict = (code: string, message: string, details?: Record<string, unknown>) => new AppError(409, code, message, details);

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class VendorLimitError extends AppError {
  constructor() {
    super(
      409,
      "FREE_ITEM_LIMIT_REACHED",
      "Free vendors can have at most three active menu items. Deactivate an active item first.",
    );
    this.name = "VendorLimitError";
  }
}

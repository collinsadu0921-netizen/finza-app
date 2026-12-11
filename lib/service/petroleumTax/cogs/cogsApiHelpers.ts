/**
 * Petroleum COGS API error mapping (Stage 03).
 */

export type CogsRpcError = { message?: string; code?: string } | null

export function mapCogsRpcError(error: CogsRpcError): {
  status: number
  code: string
  message: string
} {
  const message = error?.message ?? "Unable to process petroleum COGS."
  const prefix = message.split(":")[0].trim()

  switch (prefix) {
    case "PETROLEUM_COGS_FORBIDDEN":
    case "PETROLEUM_COGS_READONLY":
      return { status: 403, code: prefix, message }
    case "PETROLEUM_COGS_SALE_NOT_FOUND":
    case "PETROLEUM_COGS_POSTING_NOT_FOUND":
      return { status: 404, code: prefix, message }
    case "PETROLEUM_COGS_SALE_NOT_ACTIVE":
    case "PETROLEUM_COGS_INSUFFICIENT_RECEIVED":
    case "PETROLEUM_COGS_INSUFFICIENT_INVENTORY":
    case "PETROLEUM_COGS_DUPLICATE_SALE":
    case "PETROLEUM_COGS_NOT_PENDING":
    case "PETROLEUM_COGS_NOT_POSTED":
      return { status: 409, code: prefix, message }
    case "PETROLEUM_COGS_POLICY_REQUIRED":
    case "PETROLEUM_COGS_COST_BASIS_MISSING":
    case "PETROLEUM_COGS_AMOUNT_INVALID":
    case "PETROLEUM_COGS_ACCOUNT_MISSING":
      return { status: 422, code: prefix, message }
    case "PETROLEUM_COGS_REVERSAL_INVALID":
    case "PETROLEUM_COGS_POLICY_DATE_REQUIRED":
    case "PETROLEUM_COGS_POLICY_INVALID":
      return { status: 400, code: prefix, message }
    default:
      break
  }

  if (/period|closed|not open|lock/i.test(message)) {
    return { status: 409, code: "PERIOD_NOT_OPEN", message }
  }

  return {
    status: 500,
    code: "PETROLEUM_COGS_FAILED",
    message: "Unable to process petroleum COGS.",
  }
}

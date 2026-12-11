/**
 * Stage 02 external fuel movement gateway tests.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { NextRequest } from "next/server"
import {
  computeFuelMovementDigest,
  validateFuelMovementInput,
} from "@/lib/service/petroleumTax/movements/fuelMovements"

jest.mock("@/lib/supabaseServiceRole", () => ({
  getSupabaseServiceRoleClient: jest.fn(),
}))
jest.mock("@/lib/service/petroleumTax/integrationAuth", () => ({
  resolveIntegrationFromRequest: jest.fn(),
  exceedsRequestSizeLimit: jest.fn(() => false),
}))
jest.mock("@/lib/service/petroleumTax/movements/movementApiHelpers", () => ({
  movementErrorResponse: jest.requireActual(
    "@/lib/service/petroleumTax/movements/movementApiHelpers"
  ).movementErrorResponse,
  recordMovementRejection: jest.fn(() => Promise.resolve()),
}))

import { POST, GET } from "../route"
import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { resolveIntegrationFromRequest } from "@/lib/service/petroleumTax/integrationAuth"
import { recordMovementRejection } from "@/lib/service/petroleumTax/movements/movementApiHelpers"

const BUSINESS = "e0000000-0000-4000-8000-00000000a001"
const PRODUCT = "59972674-8d9e-410c-8792-b935d01b7297"
const INTEGRATION = {
  id: "11111111-1111-4111-8111-111111111111",
  business_id: BUSINESS,
  source_system: "proceed_stage02_test",
}

function adminClient(options: {
  rpcData?: unknown
  rpcError?: unknown
  statusRow?: Record<string, unknown> | null
  statusError?: unknown
  positionRow?: Record<string, unknown> | null
  positionError?: unknown
}) {
  const rpc = jest.fn(() =>
    Promise.resolve({ data: options.rpcData ?? null, error: options.rpcError ?? null })
  )
  const insert = jest.fn(() => Promise.resolve({ error: null }))
  let currentTable = ""
  const maybeSingle = jest.fn(() => {
    if (currentTable === "petroleum_fuel_receipt_positions") {
      return Promise.resolve({
        data: options.positionRow ?? null,
        error: options.positionError ?? null,
      })
    }
    return Promise.resolve({
      data: options.statusRow ?? null,
      error: options.statusError ?? null,
    })
  })
  const builder: any = {}
  builder.select = jest.fn(() => builder)
  builder.eq = jest.fn(() => builder)
  builder.maybeSingle = maybeSingle
  builder.insert = insert
  const from = jest.fn((table: string) => {
    currentTable = table
    return builder
  })
  return { rpc, from, insert, maybeSingle }
}

function validPayload(overrides: Record<string, unknown> = {}) {
  const base = {
    external_movement_id: "MOVE-001",
    external_version: 1,
    movement_type: "receipt",
    omc_product_code: "AGO",
    product_id: PRODUCT,
    quantity: "1000",
    unit: "litres",
    business_date: "2026-12-10",
    supplier_bill_number: "STG02-BILL-001",
    source_reference: "RECEIPT-1",
    checksum: "a".repeat(16),
    ...overrides,
  }
  const validated = validateFuelMovementInput(base)
  if (!validated.ok) throw new Error("Test payload invalid: " + JSON.stringify(validated.errors))
  const digest = computeFuelMovementDigest(validated.value)
  return { ...base, checksum: digest }
}

function request(body: unknown) {
  return new NextRequest("http://localhost/api/service/petroleum-tax/ingest/v1/fuel-movements", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  })
}

const RPC_MOVEMENT = {
  movement_id: "22222222-2222-4222-8222-222222222222",
  status: "matched",
  match_status_reason: "MATCHED_TO_SUPPLIER_BILL_LINE",
  matched_inventory_receipt_id: "33333333-3333-4333-8333-333333333333",
  matched_bill_id: "44444444-4444-4444-8444-444444444444",
  matched_bill_item_id: "55555555-5555-4555-8555-555555555555",
  is_duplicate: false,
}

const MATCH_POSITION = {
  billed_quantity: "30000.000000",
  received_quantity: "15000.000000",
  remaining_quantity: "15000.000000",
  active_receipt_count: 1,
}

describe("POST /api/service/petroleum-tax/ingest/v1/fuel-movements", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveIntegrationFromRequest as jest.Mock).mockResolvedValue({
      ok: true,
      integration: INTEGRATION,
    })
  })

  it("rejects missing credentials", async () => {
    const admin = adminClient({})
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)
    ;(resolveIntegrationFromRequest as jest.Mock).mockResolvedValue({
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Missing bearer credentials",
    })

    const response = await POST(request(validPayload()))
    expect(response.status).toBe(401)
  })

  it("rejects an invalid movement payload and records a rejection", async () => {
    const admin = adminClient({})
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request({ ...validPayload(), supplier_bill_number: undefined }))
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("VALIDATION_FAILED")
    expect(recordMovementRejection).toHaveBeenCalled()
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("rejects a checksum mismatch", async () => {
    const admin = adminClient({})
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request({ ...validPayload(), checksum: "b".repeat(64) }))
    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.code).toBe("CHECKSUM_MISMATCH")
    expect(admin.rpc).not.toHaveBeenCalled()
  })

  it("returns a matched receipt", async () => {
    const admin = adminClient({ rpcData: [RPC_MOVEMENT] })
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request(validPayload()))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.movement.status).toBe("matched")
    expect(body.movement.match_status_reason).toBe("MATCHED_TO_SUPPLIER_BILL_LINE")
    expect(body.duplicate).toBe(false)
    expect(admin.rpc).toHaveBeenCalledWith(
      "ingest_petroleum_fuel_movement",
      expect.objectContaining({
        p_integration_id: INTEGRATION.id,
        p_external_movement_id: "MOVE-001",
        p_supplier_bill_number: "STG02-BILL-001",
      })
    )
  })

  it("returns a partial receipt with cumulative match position", async () => {
    const admin = adminClient({
      rpcData: [
        {
          ...RPC_MOVEMENT,
          match_status_reason: "MATCHED_PARTIAL_RECEIPT",
        },
      ],
      positionRow: MATCH_POSITION,
    })
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request(validPayload({ quantity: "15000" })))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.movement.status).toBe("matched")
    expect(body.movement.match_status_reason).toBe("MATCHED_PARTIAL_RECEIPT")
    expect(body.match_position).toEqual(MATCH_POSITION)
    expect(admin.from).toHaveBeenCalledWith("petroleum_fuel_receipt_positions")
  })

  it("returns duplicate true for an idempotent replay", async () => {
    const admin = adminClient({ rpcData: [{ ...RPC_MOVEMENT, is_duplicate: true }] })
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request(validPayload()))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.duplicate).toBe(true)
  })

  it("returns an unmatched receipt without a financial link", async () => {
    const admin = adminClient({
      rpcData: [
        {
          movement_id: RPC_MOVEMENT.movement_id,
          status: "unmatched",
          match_status_reason: "SUPPLIER_BILL_NOT_FOUND",
          matched_inventory_receipt_id: null,
          matched_bill_id: null,
          matched_bill_item_id: null,
          is_duplicate: false,
        },
      ],
    })
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(admin)

    const response = await POST(request(validPayload()))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.movement.status).toBe("unmatched")
    expect(body.movement.matched_inventory_receipt_id).toBeNull()
  })
})

describe("GET /api/service/petroleum-tax/ingest/v1/fuel-movements", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(resolveIntegrationFromRequest as jest.Mock).mockResolvedValue({
      ok: true,
      integration: INTEGRATION,
    })
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(
      adminClient({
        statusRow: {
          id: RPC_MOVEMENT.movement_id,
          external_movement_id: "MOVE-001",
          external_version: 1,
          movement_type: "receipt",
          status: "matched",
          match_status_reason: "MATCHED_TO_SUPPLIER_BILL_LINE",
        },
      })
    )
  })

  it("returns the integration's own movement status", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/service/petroleum-tax/ingest/v1/fuel-movements?external_movement_id=MOVE-001&version=1"
      )
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.movement.status).toBe("matched")
  })

  it("returns 404 when the movement does not exist", async () => {
    ;(getSupabaseServiceRoleClient as jest.Mock).mockReturnValue(
      adminClient({ statusRow: null })
    )
    const response = await GET(
      new NextRequest(
        "http://localhost/api/service/petroleum-tax/ingest/v1/fuel-movements?external_movement_id=MISSING&version=1"
      )
    )
    expect(response.status).toBe(404)
  })
})

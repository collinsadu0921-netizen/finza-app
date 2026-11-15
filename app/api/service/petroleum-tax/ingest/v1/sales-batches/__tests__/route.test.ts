/**
 * OMC ingestion gateway (contract v1) — Stage 04.
 *
 * Covers: bearer authentication (missing/invalid/revoked), business derived
 * from the credential (body business_id ignored), malformed/oversized bodies,
 * structural validation → 422 with rejection audit, atomic RPC success,
 * idempotent duplicate responses, conflicts, module-disabled rejection,
 * status retrieval, and the absence of accounting side effects.
 */

import { describe, it, expect, jest, beforeEach } from "@jest/globals"
import { POST, GET } from "../route"

jest.mock("@/lib/supabaseServiceRole", () => ({
  getSupabaseServiceRoleClient: jest.fn(),
}))

import { getSupabaseServiceRoleClient } from "@/lib/supabaseServiceRole"
import { computeBatchPayloadDigest } from "@/lib/service/petroleumTax/canonicalDigest"
import { validateIngestionPayload } from "@/lib/service/petroleumTax/ingestionValidation"

const INTEGRATION_ID = "77777777-7777-4777-8777-777777777777"
const BUSINESS_A = "bbbbbbb0-0000-4000-8000-0000000000b1"
const BUSINESS_B = "bbbbbbb0-0000-4000-8000-0000000000b2"
const PRODUCT = "22222222-2222-4222-8222-222222222222"
const SECRET = "fptk_test-secret"

const rawBody = {
  external_batch_id: "OMC-001",
  external_version: 1,
  business_date: "2026-01-15",
  timezone: "Africa/Accra",
  currency_code: "GHS",
  record_count: 1,
  checksum: "0".repeat(64),
  declared_totals: {
    gross: "100.00",
    discounts: "0.00",
    refunds: "0.00",
    net: "100.00",
    cash: "100.00",
    bank: "0.00",
    card: "0.00",
    momo: "0.00",
  },
  lines: [
    {
      product_id: PRODUCT,
      omc_product_code: "PMS-001",
      unit: "litres",
      quantity: "10.000000",
      gross_sales: "100.00",
      discounts: "0.00",
      refunds: "0.00",
      net_sales: "100.00",
      transaction_classification: "sale",
    },
  ],
}

function withDigest<T extends Record<string, unknown>>(body: T): T {
  const validated = validateIngestionPayload(body)
  if (!validated.ok) throw new Error("test fixture is structurally invalid")
  return { ...body, checksum: computeBatchPayloadDigest(validated.value) }
}

// The canonical digest covers the normalized payload; the declared checksum
// must equal it (Stage 05 correction of Stage 04).
const validBody = withDigest(rawBody)

type MockConfig = {
  integration?: {
    id: string
    business_id: string
    source_system: string
    revoked_at: string | null
  } | null
  rpcResult?: { data?: unknown; error?: { code?: string; message: string } | null }
  batchRow?: Record<string, unknown> | null
  rejectionRow?: Record<string, unknown> | null
}

function createMockAdmin(config: MockConfig = {}) {
  const integration =
    config.integration === undefined
      ? { id: INTEGRATION_ID, business_id: BUSINESS_A, source_system: "omc_system", revoked_at: null }
      : config.integration

  const rejectionInsert = jest.fn().mockResolvedValue({ error: null })
  const rpc = jest.fn().mockResolvedValue(
    config.rpcResult ?? { data: [{ batch_id: "b1", is_duplicate: false }], error: null }
  )

  const from = jest.fn((table: string) => {
    if (table === "petroleum_omc_integrations") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: integration, error: null }),
      }
    }
    if (table === "petroleum_sales_batch_rejections") {
      return {
        insert: rejectionInsert,
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        order: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: config.rejectionRow ?? null, error: null }),
      }
    }
    if (table === "petroleum_sales_batches") {
      return {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn().mockReturnThis(),
        maybeSingle: jest.fn().mockResolvedValue({ data: config.batchRow ?? null, error: null }),
      }
    }
    return {}
  })

  return { from, rpc, rejectionInsert }
}

function postRequest(body: unknown, headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }) {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  return {
    url: "http://localhost/api/service/petroleum-tax/ingest/v1/sales-batches",
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => text,
  } as never
}

function getRequest(query: string, headers: Record<string, string> = { authorization: `Bearer ${SECRET}` }) {
  return {
    url: `http://localhost/api/service/petroleum-tax/ingest/v1/sales-batches?${query}`,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
  } as never
}

function mockAdmin(config: MockConfig = {}) {
  const admin = createMockAdmin(config)
  jest.mocked(getSupabaseServiceRoleClient).mockReturnValue(admin as never)
  return admin
}

beforeEach(() => {
  jest.mocked(getSupabaseServiceRoleClient).mockReset()
})

describe("POST ingestion — authentication", () => {
  it("returns 401 without a bearer credential", async () => {
    mockAdmin()
    const res = await POST(postRequest(validBody, {}))
    expect(res.status).toBe(401)
    expect((await res.json()).code).toBe("UNAUTHORIZED")
  })

  it("returns 401 for an unknown secret (no integration row)", async () => {
    mockAdmin({ integration: null })
    const res = await POST(postRequest(validBody))
    expect(res.status).toBe(401)
  })

  it("returns 401 for a revoked credential", async () => {
    mockAdmin({
      integration: {
        id: INTEGRATION_ID,
        business_id: BUSINESS_A,
        source_system: "omc_system",
        revoked_at: "2026-01-01T00:00:00Z",
      },
    })
    const res = await POST(postRequest(validBody))
    expect(res.status).toBe(401)
  })

  it("returns 413 for oversized bodies", async () => {
    mockAdmin()
    const res = await POST(
      postRequest(validBody, {
        authorization: `Bearer ${SECRET}`,
        "content-length": "2000000",
      })
    )
    expect(res.status).toBe(413)
  })

  it("returns 400 for malformed JSON", async () => {
    mockAdmin()
    const res = await POST(postRequest("{not json"))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("MALFORMED_JSON")
  })
})

describe("POST ingestion — validation and atomicity", () => {
  it("derives the business from the credential and never trusts a body business_id", async () => {
    const admin = mockAdmin()
    const res = await POST(
      postRequest({ ...validBody, business_id: BUSINESS_B, performed_by: "attacker" })
    )
    expect(res.status).toBe(201)
    const rpcCall = (admin.rpc as jest.Mock).mock.calls[0]
    expect(rpcCall[0]).toBe("ingest_petroleum_sales_batch")
    // Only the credential's integration id is passed — no business/actor field.
    expect(rpcCall[1].p_integration_id).toBe(INTEGRATION_ID)
    expect(rpcCall[1]).not.toHaveProperty("p_business_id")
    expect(JSON.stringify(rpcCall[1])).not.toContain(BUSINESS_B)
  })

  it("returns 422 with errors and records a rejection audit row for invalid payloads", async () => {
    const admin = mockAdmin()
    const res = await POST(
      postRequest({
        ...validBody,
        declared_totals: { ...validBody.declared_totals, net: 100 },
      })
    )
    expect(res.status).toBe(422)
    const body = await res.json()
    expect(body.code).toBe("VALIDATION_FAILED")
    expect(Array.isArray(body.errors)).toBe(true)
    expect(admin.rpc).not.toHaveBeenCalled()
    expect(admin.rejectionInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BUSINESS_A,
        source_system: "omc_system",
        external_batch_id: "OMC-001",
      })
    )
  })

  it("passes decimal strings to the RPC unchanged (no floating-point conversion)", async () => {
    const admin = mockAdmin()
    await POST(postRequest(validBody))
    const params = (admin.rpc as jest.Mock).mock.calls[0][1]
    expect(params.p_declared_net).toBe("100.00")
    expect(params.p_lines[0].quantity).toBe("10.000000")
    expect(params.p_lines[0].net_sales).toBe("100.00")
    // Integrity: the server-computed digest is what the RPC stores/compares.
    expect(params.p_payload_digest).toBe(validBody.checksum)
    expect(params.p_payload_digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it("rejects a sender checksum that does not match the canonical payload digest", async () => {
    const admin = mockAdmin()
    const res = await POST(
      postRequest({ ...rawBody, checksum: "9f2c1d7a4b3e5c6f8a0b1c2d3e4f5a6b" })
    )
    expect(res.status).toBe(422)
    expect((await res.json()).code).toBe("CHECKSUM_MISMATCH")
    expect(admin.rpc).not.toHaveBeenCalled()
    expect(admin.rejectionInsert).toHaveBeenCalledWith(
      expect.objectContaining({ business_id: BUSINESS_A })
    )
  })

  it("maps RPC validation failures to 422 and conflicts to 409 (with rejection audit)", async () => {
    const unitMismatch = mockAdmin({
      rpcResult: { error: { message: "PETROLEUM_UNIT_MISMATCH: line 1 unit does not match" } },
    })
    const unitRes = await POST(postRequest(validBody))
    expect(unitRes.status).toBe(422)
    expect(unitMismatch.rejectionInsert).toHaveBeenCalled()

    const conflict = mockAdmin({
      rpcResult: { error: { message: "PETROLEUM_BATCH_CONFLICT: different content" } },
    })
    const conflictRes = await POST(postRequest(validBody))
    expect(conflictRes.status).toBe(409)
    expect((await conflictRes.json()).code).toBe("BATCH_CONFLICT")
    expect(conflict.rejectionInsert).toHaveBeenCalled()
  })

  it("maps module-disabled and invalid-integration RPC failures correctly", async () => {
    mockAdmin({ rpcResult: { error: { message: "PETROLEUM_MODULE_DISABLED: not enabled" } } })
    expect((await POST(postRequest(validBody))).status).toBe(403)

    mockAdmin({ rpcResult: { error: { message: "PETROLEUM_INTEGRATION_INVALID: revoked" } } })
    expect((await POST(postRequest(validBody))).status).toBe(401)
  })

  it("returns 201 for a new batch and 200 with duplicate:true for identical retries", async () => {
    mockAdmin({
      rpcResult: {
        data: [
          {
            batch_id: "b1",
            business_id: BUSINESS_A,
            source_system: "omc_system",
            external_batch_id: "OMC-001",
            external_version: 1,
            status: "accepted",
            record_count: 1,
            declared_net: "100.00",
            received_at: "2026-01-15T00:00:00Z",
            is_duplicate: false,
          },
        ],
        error: null,
      },
    })
    const created = await POST(postRequest(validBody))
    expect(created.status).toBe(201)
    expect((await created.json()).duplicate).toBe(false)

    mockAdmin({
      rpcResult: {
        data: [
          {
            batch_id: "b1",
            status: "accepted",
            declared_net: "100.00",
            is_duplicate: true,
          },
        ],
        error: null,
      },
    })
    const duplicate = await POST(postRequest(validBody))
    expect(duplicate.status).toBe(200)
    expect((await duplicate.json()).duplicate).toBe(true)
  })
})

describe("GET ingestion status", () => {
  it("requires credentials and a valid query", async () => {
    mockAdmin()
    expect((await GET(getRequest("", {}))).status).toBe(401)

    mockAdmin()
    expect((await GET(getRequest("external_batch_id=OMC-001"))).status).toBe(400)
  })

  it("returns the batch for the credential's own business", async () => {
    mockAdmin({
      batchRow: {
        id: "b1",
        business_id: BUSINESS_A,
        source_system: "omc_system",
        external_batch_id: "OMC-001",
        external_version: 1,
        status: "accepted",
      },
    })
    const res = await GET(getRequest("external_batch_id=OMC-001&version=1"))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.batch.external_batch_id).toBe("OMC-001")
  })

  it("returns a null batch plus any rejection for unknown identities", async () => {
    mockAdmin({
      batchRow: null,
      rejectionRow: { errors: [{ code: "PETROLEUM_TOTALS_MISMATCH", message: "mismatch" }] },
    })
    const res = await GET(getRequest("external_batch_id=OMC-999&version=1"))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.batch).toBeNull()
    expect(body.rejection.errors).toHaveLength(1)
  })
})

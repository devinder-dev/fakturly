// bankid.ts — the BankID Relying Party API v6.0 for LOGIN: start an order
// (/auth), poll it (/collect), cancel it (/cancel), draw the animated QR
// code, build the app-launch link, and turn BankID's codes into its
// recommended Swedish messages. No database, no env: config arrives as
// arguments, and the clock is injectable (ADR 31). See ADR 59.
//
// HOW A BANKID LOGIN WORKS
//
//   server → POST /auth { endUserIp }        ← { orderRef, autoStartToken,
//                                                 qrStartToken, qrStartSecret }
//   the browser shows a QR code that changes every second (qrCodeData), or
//   opens the app on the same device (autoStartUrl)
//   server → POST /collect { orderRef } every 2 s until the status is
//            "complete" (→ the user's personnummer and name) or "failed"
//
// THE SEAM. Everything talks to BankID through one function, BankIdTransport.
// The real one (createFetchTransport) is fetch over mutual TLS; the unit
// tests pass a fake one with canned answers; createStubBankIdTransport is a
// whole fake BankID for development and e2e. The stub answers with the same
// statuses and bodies the live test server gave (ADR 35: stubs behave like
// the real thing), so it runs through the same parsing as production.
//
// FACTS, AND WHERE THEY COME FROM (checked 2026-12-07)
//   - OpenAPI 6.1.11 ("BankID Relying Party API v6.0"):
//     https://developers.bankid.com/assets/openapi/openapi-auth-sign-6.1.11.yaml
//   - Errors and what to do with each: https://developers.bankid.com/api-references/errors
//     Only 503 maintenance says retry; 408 and 500 say "Don't automatically
//     retry"; everything else "Don't try the same request again".
//   - New hintCodes and errorCodes "without prior notice" — both are open
//     strings here, never enums. Unknown response fields must not break the
//     response (Zod's object() drops them instead of failing).
//   - QR: https://developers.bankid.com/how-to-guides/qr-code — "The order
//     to our server is valid for 30 seconds".
//   - Messages: https://developers.bankid.com/ui-resources/user-messages
//   - MEASURED on the test server (not documented): after /cancel, /collect
//     answers 400 invalidParameters "No such order" — not failed/cancelled.
//     An order nobody picks up fails with startFailed after ~31.8 s, and the
//     next collect is "No such order" too.
//
// NEVER LOG A PERSONNUMMER. The completion data carries one. No response
// body is ever placed in an error message; a schema failure reports field
// paths, never values.

import { createHmac, createPrivateKey, X509Certificate, randomUUID, type KeyObject } from 'node:crypto'
import { isIP } from 'node:net'
import { z } from 'zod'
import { BANKID_TLS_ROOT_CA } from './bankidCertificates.ts'

// ─── Errors ───────────────────────────────────────────────────────────────

/**
 * api       — BankID answered with an errorCode (alreadyInProgress, …)
 * transport — no answer: network, TLS, timeout
 * protocol  — an answer we cannot read: not JSON, or not the documented shape
 *
 * Extends Error, not AppError: none of these is the user's fault. Wave 2
 * shows the user bankIdUserMessage(error) and logs the rest.
 */
export type BankIdErrorKind = 'api' | 'transport' | 'protocol'

export class BankIdError extends Error {
  readonly kind: BankIdErrorKind
  /** BankID's errorCode for kind 'api', else null. Open-ended: compare, never exhaust. */
  readonly errorCode: string | null
  readonly httpStatus: number | null
  /** True when the SAME request may be sent again automatically. */
  readonly retryable: boolean

  constructor(
    kind: BankIdErrorKind,
    message: string,
    options: { errorCode?: string | null; httpStatus?: number | null; retryable?: boolean; cause?: unknown } = {}
  ) {
    super(message, { cause: options.cause })
    this.name = 'BankIdError'
    this.kind = kind
    this.errorCode = options.errorCode ?? null
    this.httpStatus = options.httpStatus ?? null
    this.retryable = options.retryable ?? false
  }
}

// ─── Transport ────────────────────────────────────────────────────────────

export type BankIdPath = '/auth' | '/collect' | '/cancel'

export type BankIdHttpResponse = {
  status: number
  /** The Content-Type header, or null. JSON is parsed only when this says so. */
  contentType: string | null
  body: string
}

/** The one seam between the client and the network. */
export type BankIdTransport = (path: BankIdPath, body: Record<string, unknown>) => Promise<BankIdHttpResponse>

export type BankIdEnvironment = 'test' | 'production'

export const BANKID_BASE_URLS: Readonly<Record<BankIdEnvironment, string>> = {
  test: 'https://appapi2.test.bankid.com/rp/v6.0',
  production: 'https://appapi2.bankid.com/rp/v6.0'
}

export type BankIdTlsConfig = {
  environment: BankIdEnvironment
  /** PEM holding our RP certificate (BankID's files also hold the key — fine). */
  certificatePem: string
  /** PEM holding its private key, usually encrypted. May be the same file. */
  privateKeyPem: string
  passphrase?: string
  // No CA option, on purpose: the trusted root is ALWAYS BankID's pinned one
  // for the environment (bankidCertificates.ts). A config switch for it would
  // be one env var away from trusting an attacker's CA.
  /** Per request. ADR 51: every outbound call has a timeout. */
  timeoutMs?: number
  /** For the certificate validity check at construction. */
  now?: () => number
}

/**
 * Bun's fetch takes a `tls` option that @types/node's RequestInit does not
 * know (only @types/node is installed), so it is typed here.
 */
type BunTlsRequestInit = RequestInit & {
  tls: { cert: string; key: string; ca: string; rejectUnauthorized: boolean }
}

/** The first Bun whose fetch keeps our certificate from a server it refuses. */
export const MIN_SAFE_BUN_VERSION = '1.4.3'

/**
 * Throws unless `version` is Bun 1.4.3 or later. Exported so the tests can
 * hand it any version; createFetchTransport passes the running one.
 *
 * WHY: Bun before 1.4.3 sends the client certificate to a server that then
 * FAILS verification (oven-sh/bun#43684). Reproduced 2026-12-07: on 1.3.14 a
 * server with a self-signed certificate received ours although fetch refused
 * it; on 1.4.4 it received nothing. Only the certificate leaks — never the
 * key or a request — but a man-in-the-middle learns exactly who we are at
 * BankID. So the live client refuses to exist on such a runtime (ADR 59).
 *
 * Fails closed:
 *   - undefined — not Bun at all. Node's fetch ignores the `tls` option: no
 *     client certificate and no pinned root.
 *   - anything that is not MAJOR.MINOR.PATCH
 *   - a pre-release of 1.4.3 itself (1.4.3-canary.N): semver orders it
 *     BEFORE 1.4.3, and it may predate the fix.
 * Numbers are compared as numbers: '1.10.0' is newer than '1.4.3', although
 * it sorts before it as text.
 */
export function assertSafeBunVersion(version: string | undefined): void {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(version ?? '')
  if (!match) {
    throw new Error(`BankID: needs Bun ≥ ${MIN_SAFE_BUN_VERSION}; the runtime's version is unknown`)
  }
  const actual = [Number(match[1]), Number(match[2]), Number(match[3])]
  const minimum = MIN_SAFE_BUN_VERSION.split('.').map(Number)
  const index = actual.findIndex((part, i) => part !== minimum[i])
  const older = index === -1 ? match[4] !== undefined : (actual[index] ?? 0) < (minimum[index] ?? 0)
  if (older) {
    throw new Error(
      `BankID: needs Bun ≥ ${MIN_SAFE_BUN_VERSION} (older versions send the client certificate to servers they refuse, oven-sh/bun#43684); this is ${match[0]}`
    )
  }
}

/**
 * fetch over mutual TLS: our RP certificate proves who we are, and ONLY
 * BankID's own root CA is trusted for who they are — there is no option to
 * trust another.
 *
 * Everything that can be wrong fails HERE, at boot, not at the first login:
 *   - a runtime that leaks the certificate (assertSafeBunVersion)
 *   - an environment that is not 'test' or 'production'
 *   - a wrong passphrase. TRAP: handed to fetch, it surfaces as a misleading
 *     "FailedToOpenSocket"; createPrivateKey says ERR_OSSL_BAD_DECRYPT now.
 *   - a key that is not the certificate's (X509Certificate.checkPrivateKey)
 *   - a certificate that is expired or not yet valid
 *
 * Native fetch rather than node:https with an Agent: the Agent ignored its
 * TLS options before Bun 1.3.7 (oven-sh/bun#23985 → #21643).
 */
export function createFetchTransport(config: BankIdTlsConfig): BankIdTransport {
  assertSafeBunVersion(process.versions.bun)
  // Own properties only: environment 'constructor' would otherwise find
  // Object.prototype.constructor as a "base URL" and an undefined CA — and
  // fetch without a CA trusts the system store, i.e. any public CA.
  const environment = config.environment
  if (!Object.hasOwn(BANKID_BASE_URLS, environment) || !Object.hasOwn(BANKID_TLS_ROOT_CA, environment)) {
    throw new Error('BankID: environment must be test or production')
  }
  const baseUrl = BANKID_BASE_URLS[environment]
  const caPem = BANKID_TLS_ROOT_CA[environment].pem
  const timeoutMs = config.timeoutMs ?? 10_000

  let key: KeyObject
  try {
    key = createPrivateKey({ key: config.privateKeyPem, format: 'pem', passphrase: config.passphrase })
  } catch (cause) {
    // The passphrase is never echoed.
    throw new Error('BankID: the client key could not be read (wrong passphrase?)', { cause })
  }
  const certificate = new X509Certificate(config.certificatePem)
  if (!certificate.checkPrivateKey(key)) throw new Error('BankID: the client certificate does not match its key')
  const now = (config.now ?? Date.now)()
  if (Date.parse(certificate.validTo) <= now) {
    throw new Error(`BankID: the client certificate expired on ${certificate.validTo}`)
  }
  if (Date.parse(certificate.validFrom) > now) {
    throw new Error(`BankID: the client certificate is not valid until ${certificate.validFrom}`)
  }
  // fetch needs the key in the clear; it lives only in this closure. The
  // certificate is re-serialised too: BankID's PEM file also holds the
  // encrypted key and openssl "Bag Attributes" lines, and fetch must get
  // exactly one clean certificate.
  const keyPem = key.export({ type: 'pkcs8', format: 'pem' }).toString()
  const certificatePem = certificate.toString()

  return async (path, body) => {
    let response: Response
    let text: string
    try {
      const init: BunTlsRequestInit = {
        method: 'POST',
        // TRAP: exactly "application/json". BankID answers
        // "application/json; charset=utf-8" with 415 unsupportedMediaType.
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        // A redirect would send our client certificate to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        tls: { cert: certificatePem, key: keyPem, ca: caPem, rejectUnauthorized: true }
      }
      response = await fetch(`${baseUrl}${path}`, init)
      text = await response.text()
    } catch (cause) {
      throw transportError(path, cause)
    }
    return { status: response.status, contentType: response.headers.get('content-type'), body: text }
  }
}

// Certificate and TLS failures, as Bun and OpenSSL name them.
const TLS_FAILURE = /^(ERR_TLS_|ERR_SSL_|UNABLE_TO_|CERT_|SELF_SIGNED|DEPTH_ZERO|HOSTNAME_MISMATCH)/

/**
 * How the transport classifies a request that got no answer (exported for
 * the tests).
 *
 * A REFUSED CERTIFICATE is not a network blip: it may be an attacker, or
 * BankID changing its chain. It is never retryable, and its code is in the
 * message so monitoring can alert on it.
 *
 * Anything else (network, timeout) is retryable only for /collect: a read,
 * with the next poll due in two seconds anyway. A lost /auth may already
 * have created an order — the user starts again instead.
 */
export function transportError(path: BankIdPath, cause: unknown): BankIdError {
  const rawCode = (cause as { code?: unknown } | null)?.code
  // Only a plain runtime code goes into the message — never free text.
  const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : null
  if (code && TLS_FAILURE.test(code)) {
    return new BankIdError('transport', `BankID ${path}: TLS refused (${code})`, { retryable: false, cause })
  }
  const name = cause instanceof Error ? cause.name : 'unknown error'
  return new BankIdError('transport', `BankID ${path}: no answer (${code ?? name})`, { retryable: path === '/collect', cause })
}

// ─── QR code and app launch ───────────────────────────────────────────────

/**
 * The string to put in the QR code `seconds` after the order started:
 *
 *   "bankid." + qrStartToken + "." + seconds + "." + hex(HMAC-SHA256(qrStartSecret, seconds))
 *
 * TRAP: the HMAC key is qrStartSecret's TEXT (BankID's Java sample:
 * qrStartSecret.getBytes(US_ASCII)). It is a UUID and looks like hex, but
 * hex-decoding it gives a different key and a code no phone accepts. The
 * tests pin BankID's own worked example for 0, 1 and 2 seconds.
 *
 * Regenerate every second, server-side ("The qrStartSecret shouldn't be sent
 * to your frontend"): a photographed code is stale a second later, so it
 * cannot be relayed to someone else's phone.
 */
export function qrCodeData(qrStartToken: string, qrStartSecret: string, seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('QR seconds must be a non-negative integer')
  const qrAuthCode = createHmac('sha256', Buffer.from(qrStartSecret, 'utf8')).update(String(seconds)).digest('hex')
  return `bankid.${qrStartToken}.${seconds}.${qrAuthCode}`
}

/** Whole seconds since the order started — the `seconds` for qrCodeData. Never negative. */
export function qrSecondsSince(startedAtMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
}

/**
 * The link that opens BankID on THIS device
 * (https://developers.bankid.com/how-to-guides/autostart):
 *   'universal' — phones and mobile browsers: https://app.bankid.com/?autostarttoken=…
 *   'desktop'   — the BankID program on a computer: bankid:///?autostarttoken=…
 *
 * No `redirect` parameter: BankID has deprecated it in favour of `returnUrl`
 * in the /auth call (BankIdAuthRequest.returnUrl).
 */
export function autoStartUrl(autoStartToken: string, target: 'universal' | 'desktop' = 'universal'): string {
  const token = encodeURIComponent(autoStartToken)
  return target === 'desktop' ? `bankid:///?autostarttoken=${token}` : `https://app.bankid.com/?autostarttoken=${token}`
}

// ─── The client ───────────────────────────────────────────────────────────

export type BankIdAuthRequest = {
  /**
   * The END USER's IP address as our server saw it — not a proxy's ("not the
   * internal address of any reverse proxy"). Use lib/clientIp.ts.
   */
  endUserIp: string
  /**
   * Same-device flows: BankID opens this URL when the order is done. Must be
   * https, on an origin in the client's allowedReturnOrigins, at most 512
   * characters, and should carry a session nonce.
   */
  returnUrl?: string
  /** Text shown in the app, plain UTF-8; sent base64-encoded, at most 1500 characters encoded. */
  userVisibleData?: string
  /** Ask for BankID's risk assessment (low/moderate/high) in the completion data. */
  returnRisk?: boolean
}

export type BankIdOrder = {
  orderRef: string
  /** For autoStartUrl. */
  autoStartToken: string
  qrStartToken: string
  /** NEVER send this to the browser — the server computes the QR codes. */
  qrStartSecret: string
  /** When the order started, by the injected clock — the base for qrSecondsSince. */
  startedAtMs: number
}

export type BankIdUser = {
  /** 12 digits. BankID requires a Swedish personnummer; parse it with lib/personnummer.ts anyway. */
  personalNumber: string
  name: string
  givenName: string
  surname: string
}

export type BankIdCompletionData = {
  user: BankIdUser
  /**
   * ipAddress is the device BankID ran on. In the SAME-DEVICE (autostart)
   * flow only, compare it with the endUserIp you sent — BankID: to "ensure
   * session fixation". In the QR flow it is the phone's address and differs.
   * Normalise "::ffff:a.b.c.d" before comparing.
   */
  device: { ipAddress: string; uhi?: string }
  /** 'YYYY-MM-DDZ'. */
  bankIdIssueDate: string
  stepUp?: { mrtd?: boolean; face?: boolean }
  /** Base64 XML signature. BankID: retain completion data for "compliance and audit purposes". */
  signature: string
  ocspResponse: string
  /** Only when returnRisk was set; BankID's docs say low/moderate/high (and elsewhere "medium"). */
  risk?: string
}

export type BankIdCollect =
  | { orderRef: string; status: 'pending'; hintCode: string | null }
  | { orderRef: string; status: 'failed'; hintCode: string | null }
  | { orderRef: string; status: 'complete'; completionData: BankIdCompletionData }

export type BankIdClient = {
  auth(request: BankIdAuthRequest): Promise<BankIdOrder>
  /** Call every 2 s while pending. After complete or failed the order is gone. */
  collect(orderRef: string): Promise<BankIdCollect>
  cancel(orderRef: string): Promise<void>
}

// hintCode is open-ended: an unknown code must never break a login.
const hintCode = z
  .string()
  .nullable()
  .optional()
  .transform((code) => code ?? null)

const authResponse = z.object({
  orderRef: z.string().min(1),
  autoStartToken: z.string().min(1),
  qrStartToken: z.string().min(1),
  qrStartSecret: z.string().min(1)
})

const completionData = z.object({
  user: z.object({
    personalNumber: z.string().regex(/^\d{12}$/),
    name: z.string(),
    givenName: z.string(),
    surname: z.string()
  }),
  device: z.object({ ipAddress: z.string(), uhi: z.string().optional() }),
  bankIdIssueDate: z.string(),
  stepUp: z.object({ mrtd: z.boolean().optional(), face: z.boolean().optional() }).optional(),
  signature: z.string().min(1),
  ocspResponse: z.string().min(1),
  risk: z.string().optional()
})

const collectResponse = z.discriminatedUnion('status', [
  z.object({ orderRef: z.string().min(1), status: z.literal('pending'), hintCode }),
  z.object({ orderRef: z.string().min(1), status: z.literal('failed'), hintCode }),
  z.object({ orderRef: z.string().min(1), status: z.literal('complete'), completionData })
])

const emptyResponse = z.object({})

// `details` is optional: the 415 answer has none, although the spec lists it.
// errorCode must look like one of BankID's identifiers (alreadyInProgress,
// …): it goes into the error message, so anything else — such as text that
// echoes a personnummer — is treated as an unreadable answer instead.
const errorResponse = z.object({ errorCode: z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/), details: z.string().optional() })

export type BankIdClientOptions = {
  now?: () => number
  /**
   * The only origins a returnUrl may point to, e.g. ['https://fakturly-app.vercel.app'].
   * Required for returnUrl: BankID's app opens that URL with the user's
   * login, so it must never be built from something a client could choose.
   */
  allowedReturnOrigins?: readonly string[]
}

export function createBankIdClient(options: BankIdClientOptions & { transport: BankIdTransport }): BankIdClient {
  const { transport } = options
  const now = options.now ?? Date.now
  const allowedReturnOrigins = checkAllowedOrigins(options.allowedReturnOrigins ?? [])

  async function call<T>(path: BankIdPath, body: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> {
    const response = await transport(path, body)
    const isJson = (response.contentType ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json'
    const parsed = isJson ? parseJson(response.body) : undefined

    if (response.status === 200) {
      if (parsed === undefined) {
        throw new BankIdError('protocol', `BankID ${path}: HTTP 200 without a JSON body`, { httpStatus: 200 })
      }
      const result = schema.safeParse(parsed)
      if (!result.success) {
        // Paths only: a value at those paths may be a personnummer.
        const paths = result.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')
        throw new BankIdError('protocol', `BankID ${path}: unexpected answer at ${paths}`, { httpStatus: 200 })
      }
      return result.data
    }

    const error = errorResponse.safeParse(parsed)
    if (error.success) {
      // The errorCode is BankID's vocabulary and safe to show in logs; the
      // free-text `details` is left out — it echoes what we sent.
      throw new BankIdError('api', `BankID ${path}: ${response.status} ${error.data.errorCode}`, {
        errorCode: error.data.errorCode,
        httpStatus: response.status,
        retryable: error.data.errorCode === 'maintenance'
      })
    }
    // Not a BankID error body — e.g. nginx's HTML 403 when no client
    // certificate was presented.
    throw new BankIdError('protocol', `BankID ${path}: HTTP ${response.status} without a BankID error body`, {
      httpStatus: response.status,
      retryable: response.status === 503
    })
  }

  return {
    async auth(request) {
      // Programming errors, caught before a request leaves the server.
      if (isIP(request.endUserIp) === 0) throw new Error('BankID: endUserIp must be an IPv4 or IPv6 address')
      const body: Record<string, unknown> = { endUserIp: request.endUserIp }
      if (request.returnUrl !== undefined) body.returnUrl = checkReturnUrl(request.returnUrl, allowedReturnOrigins)
      if (request.userVisibleData !== undefined) {
        const encoded = Buffer.from(request.userVisibleData, 'utf8').toString('base64')
        if (encoded.length === 0 || encoded.length > 1500) {
          throw new Error('BankID: userVisibleData must be 1–1500 characters once base64-encoded')
        }
        body.userVisibleData = encoded
      }
      if (request.returnRisk !== undefined) body.returnRisk = request.returnRisk
      const order = await call('/auth', body, authResponse)
      return { ...order, startedAtMs: now() }
    },

    async collect(orderRef) {
      const asked = checkOrderRef(orderRef)
      const result = await call('/collect', { orderRef: asked }, collectResponse)
      // An answer about ANOTHER order — from a transport bug, a pooled
      // connection mix-up or a stub mistake — would log one person in as
      // another. Never trust it.
      if (result.orderRef !== asked) {
        throw new BankIdError('protocol', 'BankID /collect: the answer is for another order', { httpStatus: 200 })
      }
      return result
    },

    async cancel(orderRef) {
      await call('/cancel', { orderRef: checkOrderRef(orderRef) }, emptyResponse)
    }
  }
}

/** The client over mutual TLS — what production uses. */
export function createLiveBankIdClient(config: BankIdTlsConfig & BankIdClientOptions): BankIdClient {
  return createBankIdClient({ ...config, transport: createFetchTransport(config) })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function checkOrderRef(orderRef: string): string {
  if (typeof orderRef !== 'string' || orderRef.length === 0) throw new Error('BankID: orderRef is required')
  return orderRef
}

function checkAllowedOrigins(origins: readonly string[]): readonly string[] {
  for (const origin of origins) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new Error('BankID: allowedReturnOrigins must be URLs')
    }
    if (parsed.protocol !== 'https:' || parsed.origin !== origin) {
      throw new Error('BankID: allowedReturnOrigins must be bare https origins, like https://example.se')
    }
  }
  return origins
}

/**
 * Validates a returnUrl and returns the form that is SENT — the parsed,
 * canonical href, so what was checked is exactly what BankID's app opens.
 * TRAP: the WHATWG parser silently drops tabs and newlines, so
 * "https://fakturly.se\t.evil.example" parses to the host
 * fakturly.se.evil.example; the raw text is refused if it has any.
 */
function checkReturnUrl(returnUrl: string, allowedOrigins: readonly string[]): string {
  if (/[\u0000- \u007f]/.test(returnUrl)) throw new Error('BankID: returnUrl contains whitespace or control characters')
  let url: URL
  try {
    url = new URL(returnUrl)
  } catch {
    throw new Error('BankID: returnUrl is not a URL')
  }
  if (url.protocol !== 'https:') throw new Error('BankID: returnUrl must be https')
  // The origin ignores user:password@, so it would pass the allowlist. Such a
  // URL is never ours, puts a credential where logs see it, and is the shape
  // of a link built to look like another site.
  if (url.username !== '' || url.password !== '') throw new Error('BankID: returnUrl must not contain a username or password')
  // Exact origin match — never startsWith: https://fakturly.se.evil.example
  // starts with https://fakturly.se.
  if (!allowedOrigins.includes(url.origin)) throw new Error('BankID: returnUrl origin is not in allowedReturnOrigins')
  if (url.href.length > 512) throw new Error('BankID: returnUrl must be at most 512 characters')
  return url.href
}

// ─── What to tell the user ────────────────────────────────────────────────

/** Which flow the login uses — two of BankID's messages differ between them. */
export type BankIdFlow = 'qr' | 'sameDevice'

export type BankIdUserMessage = {
  /** BankID's message id, e.g. 'RFA13'; null for the one text that is ours. */
  rfa: string | null
  /** Swedish, ready to show. */
  text: string
}

/**
 * BankID's recommended user messages, verbatim from
 * https://developers.bankid.com/ui-resources/user-messages — except one
 * typo: the page's RFA15 (B) says "gitligt" for "giltigt".
 */
const RFA = {
  RFA1: 'Starta BankID-appen.',
  RFA3: 'Åtgärden avbröts. Försök igen.',
  RFA4: 'En identifiering eller underskrift pågår redan för ditt personnummer. Försök igen.',
  RFA5: 'Något gick fel. Försök igen.',
  RFA6: 'Åtgärden avbröts.',
  RFA8: 'BankID-appen svarar inte. Kontrollera att den är startad och att du har internetanslutning. Försök sedan igen.',
  RFA9: 'Skriv in din säkerhetskod i BankID-appen och välj Identifiera eller Skriv under.',
  RFA13: 'Försöker starta BankID-appen.',
  RFA15B: 'Söker efter BankID. Säkerställ att du har ett giltigt BankID på den här enheten.',
  RFA16: 'Ditt BankID är för gammalt eller spärrat. Använd ett annat BankID eller skaffa ett nytt hos din bank.',
  RFA17A: 'Du verkar inte ha BankID-appen/programmet. Installera den och skaffa ett BankID hos din bank.',
  RFA17B: 'Misslyckades att läsa av QR-koden. Starta BankID-appen och läs av QR-koden.',
  RFA21: 'En identifiering eller underskrift pågår.',
  RFA22: 'Något gick fel. Försök igen.',
  RFA23: 'Fotografera och läs av din ID-handling med BankID-appen.',
  RFA24: 'Gör en ansiktsigenkänning i BankID-appen.',
  RFA25: 'Välj hur du vill bekräfta din identitet i BankID-appen.',
  RFA26: 'Kontrollen av din ID-handling misslyckades. Försök igen.',
  RFA27: 'Ansiktsigenkänningen misslyckades. Försök igen.',
  RFA28: 'Din enhet saknar den läsare som behövs för att kontrollera ID-handlingar.',
  RFA29:
    'Du har flera BankID på din enhet. Du behöver radera alla utom ett BankID för att kunna slutföra identifieringen. Det gör du under Meny - Inställningar i din BankID-app.',
  RFA30: 'Bekräftelsen av din identitet misslyckades. Försök igen.'
} as const

type RfaKey = keyof typeof RFA

function rfa(key: RfaKey): BankIdUserMessage {
  // 'RFA15B' → 'RFA15': the variant letter is ours, not part of BankID's id.
  return { rfa: key.replace(/[AB]$/, ''), text: RFA[key] }
}

const PENDING: Readonly<Record<string, RfaKey>> = {
  noClient: 'RFA1',
  // (A) is for the BankID program on a computer, (B) for the app on a phone.
  // Only the login UI knows which device it is on; wave 2 picks (A) there
  // and adds its text (ADR 59). Until then, (B).
  started: 'RFA15B',
  userMrtd: 'RFA23',
  userSign: 'RFA9',
  processing: 'RFA21',
  userStepUp: 'RFA25',
  userFace: 'RFA24'
}

const FAILED: Readonly<Record<string, RfaKey>> = {
  expiredTransaction: 'RFA8',
  certificateErr: 'RFA16',
  userCancel: 'RFA6',
  cancelled: 'RFA3',
  mrtdVerificationFailed: 'RFA26',
  facialRecognitionFailed: 'RFA27',
  nfcNotSupportedByDevice: 'RFA28',
  multipleBankIdsOnDevice: 'RFA29',
  stepUpFailed: 'RFA30'
}

/**
 * The message to show for a pending or failed order, or for an error —
 * following the actions in BankID's API reference. Unknown codes get BankID's
 * general messages (RFA21 while pending, RFA22 otherwise), as it instructs.
 *
 * One choice is ours, because BankID publishes no rule for RFA17's (A)/(B):
 * startFailed is (B) "couldn't read the QR code" in the QR flow and (A) on
 * the same device. RFA15's texts name their device themselves ((A) "den här
 * datorn", (B) "den här enheten"); started is (B) until wave 2 can tell the
 * desktop program from a phone.
 */
export function bankIdUserMessage(
  source: Exclude<BankIdCollect, { status: 'complete' }> | BankIdError,
  flow: BankIdFlow
): BankIdUserMessage {
  if (source instanceof BankIdError) {
    if (source.kind === 'transport') return rfa('RFA5')
    if (source.errorCode === 'alreadyInProgress') return rfa('RFA4')
    if (source.errorCode === 'requestTimeout' || source.errorCode === 'internalError' || source.errorCode === 'maintenance') {
      return rfa('RFA5')
    }
    // invalidParameters, unauthorized, … are OUR bugs — BankID: not to be
    // "communicated to the user as a BankID error". A general message.
    return rfa('RFA22')
  }

  const code = source.hintCode ?? ''
  // Own properties only: a hintCode named "constructor" or "__proto__" would
  // otherwise find Object.prototype's members instead of falling through.
  const pendingKey = Object.hasOwn(PENDING, code) ? PENDING[code] : undefined
  const failedKey = Object.hasOwn(FAILED, code) ? FAILED[code] : undefined
  if (source.status === 'pending') {
    if (code === 'outstandingTransaction') return rfa(flow === 'sameDevice' ? 'RFA13' : 'RFA1')
    return rfa(pendingKey ?? 'RFA21')
  }
  if (code === 'startFailed') return rfa(flow === 'qr' ? 'RFA17B' : 'RFA17A')
  if (code === 'notSupportedByUserApp') {
    // BankID: "Ask the user to update to the latest version" — no RFA text exists.
    return { rfa: null, text: 'Uppdatera BankID-appen till den senaste versionen och försök igen.' }
  }
  return rfa(failedKey ?? 'RFA22')
}

// ─── The stub: a fake BankID that behaves like the test server ────────────

/** Skatteverket's test personnummer 198501012382 — reserved, never a real person. */
export const STUB_BANKID_IDENTITY: BankIdUser = {
  personalNumber: '198501012382',
  name: 'Testa Testsson',
  givenName: 'Testa',
  surname: 'Testsson'
}

export type StubBankIdOptions = BankIdClientOptions & {
  /** The collect at which the order ends (default 3: pending, pending, then the outcome). */
  completeAfterCollects?: number
  /**
   * How it ends. Default: complete as STUB_BANKID_IDENTITY. `risk` is only
   * returned when the order asked for it (returnRisk), as the real server does.
   */
  outcome?: { status: 'complete'; user?: BankIdUser; risk?: 'low' | 'moderate' | 'high' } | { status: 'failed'; hintCode: string }
  /**
   * An order the app has not picked up fails with startFailed after this
   * (default 30 s, like the real server). Once it has reported userSign the
   * user is in the app, and the limit no longer applies.
   */
  orderTtlMs?: number
  /**
   * The device address BankID reports. Default: the endUserIp — true for the
   * SAME-DEVICE flow only. In a QR login it is the phone's address, so give
   * QR e2e tests a different one, or an IP check that is wrong for QR passes.
   */
  deviceIpAddress?: string | ((endUserIp: string) => string)
}

/** BankID: timed-out orders stay collectable for 3 min 10 s. Older ones are forgotten. */
const STUB_ORDER_RETENTION_MS = 190_000
const STUB_MAX_ORDERS = 10_000

/**
 * A fake BankID at the HTTP level: same statuses, same bodies, same rules
 * as the test server measured on 2026-12-07:
 *   - an order can be collected until it ends; after that, and after
 *     /cancel, collect answers 400 invalidParameters "No such order"
 *   - an order still at outstandingTransaction after orderTtlMs fails with
 *     startFailed; once it has reported userSign, time no longer fails it
 *   - /auth without endUserIp is 400 invalidParameters "Missing endUserIp"
 */
export function createStubBankIdTransport(options: StubBankIdOptions = {}): BankIdTransport {
  const now = options.now ?? Date.now
  const completeAfter = options.completeAfterCollects ?? 3
  const outcome = options.outcome ?? { status: 'complete' }
  const ttlMs = options.orderTtlMs ?? 30_000
  if (!Number.isInteger(completeAfter) || completeAfter < 1) throw new Error('completeAfterCollects must be ≥ 1')

  // pickedUp: the order has reported userSign — the user is in the app.
  type StubOrder = { createdAt: number; collects: number; pickedUp: boolean; endUserIp: string; returnRisk: boolean }
  const orders = new Map<string, StubOrder>()

  // Abandoned orders are forgotten, so a long-running demo cannot grow the
  // map forever. A Map iterates in insertion order: the oldest come first.
  function evict(at: number): void {
    for (const [orderRef, order] of orders) {
      if (at - order.createdAt <= ttlMs + STUB_ORDER_RETENTION_MS && orders.size < STUB_MAX_ORDERS) break
      orders.delete(orderRef)
    }
  }

  const json = (status: number, body: unknown): BankIdHttpResponse => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body)
  })
  const noSuchOrder = () => json(400, { errorCode: 'invalidParameters', details: 'No such order' })

  return async (path, body) => {
    if (path === '/auth') {
      const endUserIp = body.endUserIp
      if (typeof endUserIp !== 'string' || endUserIp === '') {
        return json(400, { errorCode: 'invalidParameters', details: 'Missing endUserIp' })
      }
      const createdAt = now()
      evict(createdAt)
      const orderRef = randomUUID()
      orders.set(orderRef, { createdAt, collects: 0, pickedUp: false, endUserIp, returnRisk: body.returnRisk === true })
      return json(200, { orderRef, autoStartToken: randomUUID(), qrStartToken: randomUUID(), qrStartSecret: randomUUID() })
    }

    const orderRef = typeof body.orderRef === 'string' ? body.orderRef : ''
    const order = orders.get(orderRef)
    if (!order) return noSuchOrder()

    if (path === '/cancel') {
      orders.delete(orderRef)
      return json(200, {})
    }

    // /collect. Once an order has ended, it is gone: "An order can't be collected twice."
    // The 30-second start limit is for an order nobody has picked up.
    if (!order.pickedUp && now() - order.createdAt > ttlMs) {
      orders.delete(orderRef)
      return json(200, { orderRef, status: 'failed', hintCode: 'startFailed' })
    }
    order.collects += 1
    if (order.collects < completeAfter) {
      if (order.collects === 1) return json(200, { orderRef, status: 'pending', hintCode: 'outstandingTransaction' })
      order.pickedUp = true
      return json(200, { orderRef, status: 'pending', hintCode: 'userSign' })
    }
    orders.delete(orderRef)
    if (outcome.status === 'failed') return json(200, { orderRef, status: 'failed', hintCode: outcome.hintCode })
    const issued = new Date(now()).toISOString().slice(0, 10)
    const deviceIp = options.deviceIpAddress
    return json(200, {
      orderRef,
      status: 'complete',
      completionData: {
        user: outcome.user ?? STUB_BANKID_IDENTITY,
        device: { ipAddress: typeof deviceIp === 'function' ? deviceIp(order.endUserIp) : (deviceIp ?? order.endUserIp) },
        bankIdIssueDate: `${issued}Z`,
        signature: Buffer.from('<stub-signature/>').toString('base64'),
        ocspResponse: Buffer.from('stub-ocsp').toString('base64'),
        ...(order.returnRisk && outcome.risk ? { risk: outcome.risk } : {})
      }
    })
  }
}

/**
 * The stub behind the same client code as production. Wave 2 must refuse it
 * when NODE_ENV is production (as ADR 35 does for Stripe and Resend): with
 * the stub on, anyone logs in as whoever the stub identity maps to.
 */
export function createStubBankIdClient(options: StubBankIdOptions = {}): BankIdClient {
  return createBankIdClient({ ...options, transport: createStubBankIdTransport(options) })
}

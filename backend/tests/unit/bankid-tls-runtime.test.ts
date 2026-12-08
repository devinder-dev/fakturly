// bankid-tls-runtime.test.ts — a tripwire for the RUNTIME, not our code.
//
// Bun before 1.4.3 sends an mTLS client certificate to a server whose own
// certificate it then refuses (oven-sh/bun#43684). Measured 2026-12-07: on
// 1.3.14 a server with a self-signed certificate received our BankID
// certificate although fetch refused the connection; on 1.4.4 it received
// nothing. Only the certificate leaks — never the private key or a request —
// but the BankID client must not run on a runtime that does this (ADR 59).
//
// Local only: a TLS server on 127.0.0.1 with a throwaway certificate made by
// `openssl` at test time (a committed key would trip CI's secrets check).
// Skipped where openssl is missing.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { createServer, type Server } from 'node:tls'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BANKID_TLS_ROOT_CA } from '../../src/lib/bankidCertificates.ts'

const describeWithOpenssl = Bun.which('openssl') ? describe : describe.skip

const PEM = readFileSync(new URL('../fixtures/bankid/FPTestcert5_20240610.pem', import.meta.url), 'utf8')
const CLIENT_CERT = new X509Certificate(PEM).toString()
const CLIENT_KEY = createPrivateKey({ key: PEM, format: 'pem', passphrase: 'qwerty123' })
  .export({ type: 'pkcs8', format: 'pem' })
  .toString()

describeWithOpenssl('the runtime does not leak our client certificate', () => {
  let directory = ''
  let serverCert = ''
  let server: Server
  let port = 0
  const received: string[] = []

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'fakturly-tls-'))
    const generated = Bun.spawnSync([
      'openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '1',
      '-keyout', join(directory, 'server.key'), '-out', join(directory, 'server.crt')
    ])
    if (generated.exitCode !== 0) throw new Error('openssl could not create a test certificate')
    serverCert = readFileSync(join(directory, 'server.crt'), 'utf8')

    // Asks for a client certificate and records what arrives.
    server = createServer(
      { key: readFileSync(join(directory, 'server.key')), cert: serverCert, requestCert: true, rejectUnauthorized: false },
      (socket) => {
        const peer = socket.getPeerCertificate()
        received.push(peer?.subject ? String(peer.subject.CN) : 'none')
        socket.end('HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n')
      }
    )
    server.on('tlsClientError', () => {}) // the refused handshake; expected
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as { port: number }).port
  })

  afterAll(() => {
    server?.close()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  async function connect(ca: string): Promise<string> {
    return fetch(`https://localhost:${port}/`, {
      tls: { cert: CLIENT_CERT, key: CLIENT_KEY, ca, rejectUnauthorized: true },
      signal: AbortSignal.timeout(5_000)
    } as RequestInit).then(
      (response) => `HTTP ${response.status}`,
      () => 'refused'
    )
  }

  test('control: a server the client trusts DOES receive the certificate (so the detector works)', async () => {
    received.length = 0
    expect(await connect(serverCert)).toBe('HTTP 200')
    await Bun.sleep(200)
    expect(received).toEqual(['FP Testcert 5'])
  })

  test(`🔑 a server that fails verification receives NOTHING (Bun ${Bun.version}; needs ≥ 1.4.3)`, async () => {
    received.length = 0
    expect(await connect(BANKID_TLS_ROOT_CA.test.pem)).toBe('refused')
    await Bun.sleep(200)
    expect(received).toEqual([])
  })
})

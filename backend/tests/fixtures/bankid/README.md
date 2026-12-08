# BankID test certificate

`FPTestcert5_20240610.pem` is **BankID's public test certificate** for relying
parties. It is not a secret: BankID publishes it, and its passphrase, for
everyone to use against their test environment.

- **Source:** <https://developers.bankid.com/test-portal/test-information>,
  inside `https://cdn.bankid.com/tools/FPTestcert5_20240703.zip`. It was
  downloaded on 2026-12-07, and the file is unchanged.
- **Passphrase:** `qwerty123`, as published on that page.
- **Contents:** the certificate, then its *encrypted* private key, in PEM format,
  with CRLF line endings and the "Bag Attributes" lines that openssl writes. Do
  not convert or clean the file: `.gitattributes` keeps git from changing it,
  and `tests/unit/bankid.test.ts` checks its SHA-256.
- **Subject:** `CN=FP Testcert 5`. **Issuer:** `CN=Testbank A RP CA v1 for BankID Test`.
- **Valid until:** 2029-05-28. **SHA-256 fingerprint:** `EF:15:B3:…:1A:D5:F5`.

The certificate only works against `appapi2.test.bankid.com`. There is no test
BankID in production.

CI's "No secrets committed" job looks for unencrypted `PRIVATE KEY` blocks. This
key is encrypted, so the check passes. If that check is ever widened to catch
encrypted keys too, exclude this folder.

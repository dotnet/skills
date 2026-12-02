# Cryptography Breaking Changes (.NET 11)

These breaking changes affect projects using cryptography APIs. Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/11

> This reference is selective; check the current official list for other changes.

## Behavioral Changes

### DSA removed from macOS

**Impact: Medium (macOS only).** Finite-field DSA is no longer supported on macOS; affected APIs throw `PlatformNotSupportedException`. ECDSA is unaffected.

```csharp
// BREAKS on macOS in .NET 11
using var dsa = DSA.Create();
var signature = dsa.SignData(data, HashAlgorithmName.SHA256);

// FIX: Use a different algorithm
using var ecdsa = ECDsa.Create();
var signature = ecdsa.SignData(data, HashAlgorithmName.SHA256);
```

**Fix:** Migrate from DSA to a more modern algorithm:
- **ECDSA** — recommended replacement for digital signatures
- **RSA** — alternative if ECDSA is not suitable
- **Ed25519** — if available in your scenario

This change only affects macOS. DSA continues to work on Windows and Linux (though it is generally considered a legacy algorithm). Existing DSA signatures and keys cannot be verified with ECDSA or RSA: retain a compatible verification path for legacy data or migrate signatures and keys with the producer.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/cryptography/11/dsa-removed-macos

### AIA certificate downloads disabled by default during client-certificate validation (Preview 3)

**Impact: Medium.** Server-side `SslStream` client-certificate validation disables AIA (Authority Information Access) downloads by default when no custom chain policy is supplied. A custom policy's `DisableCertificateDownloads` value is respected.

**Fix:** If using mTLS where client certificates rely on AIA URLs for intermediate CAs, either:
- Supply required intermediates on the server, for example in `X509ChainPolicy.ExtraStore`.
- Have clients send the intermediates. Keep roots in the server's trusted root store; `ExtraStore` does not establish trust.
- Only if necessary, allow AIA downloads via a custom `CertificateChainPolicy` with `DisableCertificateDownloads = false`. This can contact client-supplied endpoints and add latency.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/networking/11/sslstream-aia-downloads-disabled

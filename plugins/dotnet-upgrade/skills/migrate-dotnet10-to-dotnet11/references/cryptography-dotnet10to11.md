# Cryptography Breaking Changes (.NET 11)

These breaking changes affect projects using cryptography APIs. Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/11

## Obsoleted APIs

### AsnEncodedData.RawData setter obsoleted (SYSLIB0065)

**Impact: Low (High for projects using `TreatWarningsAsErrors` that set `RawData`).** Setting `AsnEncodedData.RawData` now produces warning SYSLIB0065.

**Fix:** Use the constructor of the appropriate type to decode the data, or use `AsnEncodedData.CopyFrom(AsnEncodedData)` for mutable scenarios.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/cryptography/11/obsolete-apis

## Behavioral Changes

### DSA removed from macOS

**Impact: Medium (macOS only).** DSA (Digital Signature Algorithm) has been removed from macOS. Code that uses DSA for signing or verification throws `PlatformNotSupportedException` on macOS.

```csharp
// BREAKS on macOS in .NET 11
using var dsa = DSA.Create();
var signature = dsa.SignData(data, HashAlgorithmName.SHA256);

// FIX for new signatures: use a different algorithm
using var ecdsa = ECDsa.Create();
var signature = ecdsa.SignData(data, HashAlgorithmName.SHA256);
```

**Fix:** It depends on what the code does with DSA:
- **Signing new data:** use ECDSA, or RSA if ECDSA is not suitable. Re-sign stored data where you can.
- **Verifying existing DSA signatures:** ECDSA and RSA cannot verify a DSA signature. Keep that verification on Windows or Linux, or in a service that runs on those platforms.

This change only affects macOS. DSA continues to work on Windows and Linux (though it is generally considered a legacy algorithm).

### AIA certificate downloads disabled by default during client-certificate validation

**Impact: Medium.** AIA (Authority Information Access) certificate downloads are now disabled by default when performing server-side client-certificate chain validation. Previously the runtime would attempt to fetch intermediate CA certificates online. The new default applies only when no custom `CertificateChainPolicy` is set.

**Fix:** If using mTLS where client certificates rely on AIA URLs for intermediate CAs, either:
- Have clients send the full chain including intermediates
- Supply the missing intermediates on the server, through the machine's intermediate certificate store or `ExtraStore` on a custom `X509ChainPolicy`. When you supply a custom policy, set `DisableCertificateDownloads = true` to keep the .NET 11 default; a new `X509ChainPolicy` has downloads enabled. For a private root, use `TrustMode = X509ChainTrustMode.CustomRootTrust` with `CustomTrustStore`.
- Only as a last resort (not recommended, because it is a performance and security risk): set `SslServerAuthenticationOptions.CertificateChainPolicy` to a custom `X509ChainPolicy` with `DisableCertificateDownloads = false`

Source: https://github.com/dotnet/runtime/pull/125049

### HKDF on Windows uses the CNG implementation

**Impact: Low (Windows only).** `HKDF.DeriveKey` and `HKDF.Expand` now throw `CryptographicException` on Windows when the input keying material or pseudorandom key is larger than 2,048 bytes.

**Fix:** Keep HKDF inputs at or below 2,048 bytes.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/cryptography/11/hkdf-windows-cng

### Linux AIA certificate fetching limited to two fetches per chain build

**Impact: Low–Medium (Linux and other OpenSSL platforms).** `X509Chain.Build` now performs at most two AIA downloads per chain build, matching Windows. Chains that need more downloads to complete now fail.

**Fix:** Supply intermediate certificates through `X509ChainPolicy.ExtraStore`, or install them in the certificate store.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/cryptography/11/aia-fetch-limit-linux

## Networking

### HttpClient high-cardinality metrics use observable counters (RC 1)

**Impact: Low.** The `http.client.open_connections` and `http.client.active_requests` instruments are now `ObservableUpDownCounter` instead of `UpDownCounter`. OpenTelemetry, Prometheus exporters, `dotnet-counters`, and `dotnet-monitor` are not affected.

**Fix:** Code that listens with a `MeterListener` directly must call `RecordObservableInstruments()` periodically to receive these measurements.

Source: https://learn.microsoft.com/en-us/dotnet/core/compatibility/networking/11/http-metrics-observable-counters

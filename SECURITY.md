# Security Policy

## Supported Versions

The latest version on the default branch is actively maintained and supported for security updates.

Older commits, release artifacts that are no longer on that branch, and unofficial forks are not supported.

## Reporting a Vulnerability

Report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/tuen-ai/qrtrans/security/advisories/new) on this repository.

If private reporting is unavailable, open a minimal public issue that only requests private contact. Do not include vulnerability details, proof-of-concept payloads, or reproduction steps in that issue.

Please avoid public disclosure of sensitive details before a fix is ready. Include reproduction steps and the affected components in the private report (for example, the sender page, the camera receiver, QR payload parsing, or SHA-256 verification).

You can expect an initial response within 7 days.

## Scope

QRTRANS is a client-side web app that transfers files between devices with animated QR codes scanned by a camera. Transfers are verified with SHA-256. File contents are not uploaded; the app has no backend.

The following are in scope:

- Cross-site scripting and other injection issues in the web UI
- Unsafe handling of malformed or malicious QR payloads (including decode, decompression, and reassembly)
- Integrity-verification failures, including a SHA-256 check that can be skipped or made to accept a wrong file
- Content Security Policy or service-worker bypasses that allow unexpected code execution or network requests
- Vulnerabilities in dependencies that are shipped in the client app

The optical channel is visible to anyone who can see the display. Someone photographing the screen during a transfer is outside the scope of this policy.

# Security

Report a suspected vulnerability through GitHub's private vulnerability reporting
on this repository. Do not open a public issue for an exploitable report.

## Model

- The fallback updater trusts the npm registry's HTTPS response for version
  metadata and the tarball's sha512 integrity value. Compromise of the npm
  account or the registry response is outside what this package can detect.
- Tarball entries are treated as untrusted: only regular files are accepted,
  paths are normalized and confined to the package directory, symlink
  directory traversal is rejected, and compressed/unpacked/file/count limits
  are enforced.
- A package that changes dependency metadata is refused by the fallback. It
  never runs package managers, lifecycle scripts, or arbitrary subprocesses.
- Backups and the update journal live under the caller-supplied dataDir; they
  can contain the previous plugin code and should not be made world-readable.

## Out of scope

- A malicious package version published by the legitimate package owner.
- Host APIs or credentials outside this package.
- Recovering a plugin that cannot boot far enough to run its own recovery code.

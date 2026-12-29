# Live run of Harbor 0.58.0, 2026-12-29 (UTC)

`node scripts/vm/run-vm-tests.mjs --fresh` on a cloud server that was wiped to a clean Ubuntu 24.04 first (x86-64, 4 processors,
8 GB), with the archive built from commit 0bd4539. All 17 checks passed.

It proves on real Docker: the install on a clean machine, a second install over it, apps side by side, a workflow in n8n that
survives *Remove* and *Reinstall*, missing data that is never replaced by empty data, an install cut by a restart of
Harbor, the login, Cockpit and Portainer, encryption at rest, a restart of the machine, and refused packages.

It does not cover: addresses on the internet (`--exposure` was not used). The other live results of 0.58.0 are in
[VERIFICATION.md](../../VERIFICATION.md). The screenshots stay out of the repository.

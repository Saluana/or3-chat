# Dashboard operator on Debian Bookworm

These are the unmodified Debian security builds of libc6 and libc-bin for amd64 and arm64, version 2.36-9+deb12u15. Debian records the fix in [DLA-4975-1](https://security-tracker.debian.org/tracker/CVE-2026-136270). Both hashes for each architecture were checked against APT metadata signed by the Debian archive keyring on December 13, 2026.

Source packages and binary names are under [the Debian security archive](https://deb.debian.org/debian-security/pool/updates/main/g/glibc/). Each local file named `PACKAGE_ARCH.deb` is `PACKAGE_2.36-9+deb12u15_ARCH.deb` there. The build mounts the directory read-only and installs only the target architecture. Remove this overlay when both architectures of the pinned operator base include the fix. Keep the separate application base on a patched Debian 13 digest.

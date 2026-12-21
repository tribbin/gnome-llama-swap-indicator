# Security policy

## Reporting a vulnerability

Report security vulnerabilities through GitHub private vulnerability
reporting:

https://github.com/tribbin/gnome-llama-swap-indicator/security/advisories/new

Please do not open a public issue for an unreported vulnerability.

## Scope

This repository: the extension code, its settings and keyring handling,
and the packaging scripts. Vulnerabilities in the llama-swap server
itself belong upstream at https://github.com/mostlygeek/llama-swap.

## Response

Reports are acknowledged within about a week. Confirmed issues are fixed
as soon as a release can carry them.

For what the extension sends over the network and how the plain-HTTP
route gate protects it, see [SECURITY-TRUST.md](SECURITY-TRUST.md).
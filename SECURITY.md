# Security policy

## Supported versions

Saldo is a personal project, pre-1.0, with no releases yet. Only the `main`
branch is supported, and fixes land there.

## Reporting a vulnerability

Please report it privately, not in a public issue. Use GitHub's private
vulnerability reporting: open this repository's **Security** tab and choose
**Report a vulnerability**.

Include:

- what you found and which part of Saldo it affects (CLI, MCP server, skill,
  sync, dashboard or its HTTP API);
- the commit you tested and how to reproduce it, using invented data;
- what an attacker could do with it.

Do not send real ledger contents, Pluggy credentials, API keys or other
personal data. If you found a leaked credential, say so without pasting it.

This is a one-person project with no support commitment, so there is no
promised response time and no bounty.

## Threat model

What Saldo protects, what it does not, and how credentials and local files are
handled are described in [docs/privacy-and-security.md](docs/privacy-and-security.md).

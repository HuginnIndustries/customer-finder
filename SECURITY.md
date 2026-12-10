# Security policy

## Supported versions

Only the latest release candidate on the default development branch is supported before 1.0.0. Security fixes land
there first.

## Reporting a vulnerability

Report vulnerabilities privately. Do **not** open a public issue. Use GitHub's private vulnerability reporting
(**Security → Report a vulnerability**) on
[`HuginnIndustries/customer-finder`](https://github.com/HuginnIndustries/customer-finder/security/advisories/new).
<!-- TODO(James): add a security e-mail address here (the HuginnIndustries org profile has no e-mail set), or keep
private vulnerability reporting as the only channel and enable it right after the repository goes public. -->
Please include:

- the version (`customer-finder --version`), the OS and the Node.js version;
- the steps to reproduce, and what you expected instead;
- whether a secret, a local file or another host is reachable as a result.

We aim to acknowledge reports within 7 days and to agree a disclosure date with you once a fix is ready.

## Threat model in one paragraph

customer-finder is a single-user, local application.

- **Trusted:** the user, the machine and the user's chosen providers.
- **Untrusted:** every byte that comes from the network or from imported files. That covers prospect websites,
  search results, LLM output, dataset and OSM files, Overpass and NPI answers, and CSV lists.
- **Hostile:** other web pages open in the same browser. They must not be able to drive the local server
  (DNS rebinding, CSRF, cross-origin reads).

The main controls are:

- **Local server:** listens on `127.0.0.1` only. It checks the Host allowlist, uses a launch token that becomes an
  `HttpOnly; SameSite=Strict` session, and requires CSRF token + `Origin` + `Sec-Fetch-Site` checks. There is no
  CORS, and HTML runs under a strict CSP.
- **Fetch gate** for untrusted URLs: public IPs only (resolved and pinned), ports 80/443, every redirect hop
  re-checked, plus caps and timeouts. HTML extraction runs in a worker thread with input and output caps and a time
  budget.
- **Secrets:** OS keychain storage. A plaintext `0600` file is used only by explicit opt-in. Secrets are redacted
  everywhere and never sent to the browser.
- **Credential forwarding:** provider clients have fixed hosts and no redirects. The LLM client refuses redirects
  and never reads ambient credentials.
- **Rendering:** text-only (no HTML injection sinks; Biome rule + test).
- **CSV exports:** a formula-injection guard.

Details: [`docs/architecture.md`](docs/architecture.md), [`docs/privacy.md`](docs/privacy.md).

## Out of scope

- Attacks that need the local user account or administrator rights. Same-user malware can read the database and,
  with the file backend, the secrets file.
- What your chosen AI or search provider does with the data you send it.
- Denial of service by a provider you configured yourself.

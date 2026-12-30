# Security

Ferry gives software that you do not control access to your computer. That is its purpose, so please read what protects you and what does not.

## Who gets in

- On stdio, only the program that started Ferry can use it.
- Over HTTP, Ferry listens on `127.0.0.1` unless you choose otherwise. Every call needs an access token. An app gets one through OAuth with PKCE, after you entered the owner token on Ferry's own page. An access token lasts an hour, and an app that was not used for 90 days has to ask again.
- Ferry stores only a fingerprint of the owner token and of the tokens it gives out. After five wrong owner tokens from one address it accepts none from there for 15 minutes.
- `ferry owner-token --new` disconnects every app at once, also one that you are just approving.

## What limits an app

Without `--trusted`, an app works in one project at a time, and Ferry refuses other folders, files that usually hold secrets, and shell commands that it recognises as using the network or destroying something.

Know the limits of this:

- **It is not a sandbox.** An app with `tests-only` or `full-write` can run programs, and a program that it wrote can do anything your user account can do.
- **Masking works by pattern.** A secret in an unusual form is not recognised.
- **Text can mislead a model.** A web page, an issue or a file can contain instructions for the AI. Ferry tells the model to treat such text as information, but cannot make sure of it.
- Whoever has the owner token has your computer. Enter it only on the page of your own Ferry, and check the address first.

For work with content that you do not trust, use a virtual machine or a separate user account.

## What is stored

Everything stays in Ferry's data folder on your computer, readable by your user only: the sign-ins, the audit log (30 days), the output of commands, and the previous content of files the AI changed (the last 100 changes of each project). That content can include secrets, if the file did. Ferry sends nothing to its authors.

What the AI reads goes to the chat app that you connected, under that app's terms.

## Reporting a problem

Please report a vulnerability with **Security → Report a vulnerability** on GitHub, not in a public issue.

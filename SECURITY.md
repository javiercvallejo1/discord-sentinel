# Security

Report a vulnerability privately: on the repository's **Security** tab, choose **Report a vulnerability** (GitHub security advisories). Do not open a public issue, and do not include a real token.

What matters most here:

- **Bot tokens**: anything that exposes one, in a log, a command line, a file others can read or a message.
- **Permission bypass**: anything that lets someone other than the owner reach a bot, or lets a session do what should have needed the owner's approval.

Fixes go into the latest release.

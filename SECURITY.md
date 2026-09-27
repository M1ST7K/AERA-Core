# Security

Keep all provider credentials and signing material outside Git. Desktop and tracking code must not access server secrets. Production deployments use only dedicated AERA infrastructure and must pass the [isolation preflight](docs/runbooks/infrastructure-isolation.md) before Docker changes.

Report a suspected vulnerability privately to the repository maintainers through GitHub's private vulnerability reporting. Do not put secrets or exploit details in a public issue. For the concrete deployment procedure, see [production deployment](docs/runbooks/production-deploy.md).

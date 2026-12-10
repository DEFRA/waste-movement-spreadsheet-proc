<!-- Managed by agent: keep this guide aligned with the workflow YAML. -->
<!-- Last updated: 2026-12-09 -->

# GitHub Actions

**Precedence:** this file wins for `.github/workflows/`. Explicit user instructions take precedence.

## Workflow files

- [check-pull-request.yml](./check-pull-request.yml) runs on pull requests to `main` or `minimal`. It audits, checks format and lint, runs Vitest, waits for the Sonar quality gate (skipped for Dependabot), then builds the Docker image.
- [publish.yml](./publish.yml) tests and publishes pushes to `main` with `DEFRA/cdp-build-action/build`. The Sonar scan uses `continue-on-error` so a missing token does not block the image publish.
- [publish-hotfix.yml](./publish-hotfix.yml) is dispatched by hand. Checkout uses `fetch-depth: 0`. Sonar runs after the hotfix publish and does not continue on error.

## Sonar

Scans use `SonarSource/sonarqube-scan-action@v8.2.1` and [sonar-project.properties](../../sonar-project.properties). The repository secret `SONAR_TOKEN` must exist. Do not invent a token value. The pull request job passes `-Dsonar.qualitygate.wait=true`.

## Conventions

Use `.nvmrc` and the npm cache. Do not add frontend, Notify, or Pay secrets to these workflows.

Promoting one build through dev, test, ext-test, and prod is a CDP step. These workflows publish the image; they do not promote it.

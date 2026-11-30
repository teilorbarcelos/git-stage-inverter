# Publishing Git Stage Inverter

Current extension ID:

```text
teilorbarcelos.git-stage-inverter
```

There are two supported ways to publish:

- **Trusted Publishing with GitHub Actions (recommended)** — uses OIDC and does not store a PAT.
- **Manual VSIX upload** — simple for a one-off release.

Global Azure DevOps PATs are being retired on **December 1, 2026**, so Trusted Publishing is the long-term path.

## Option A — Trusted Publishing with GitHub Actions

The workflow is already in the repository at `.github/workflows/publish.yml`.

### 1. Create the trusted publishing policy

1. Open <https://marketplace.visualstudio.com/manage>.
2. Open the publisher **`teilorbarcelos`**.
3. Select **Trusted Publishing**.
4. Expand **Create** and enter:

   - **Policy name**: `Release workflow`
   - **Repository owner**: `teilorbarcelos`
   - **Repository**: `git-stage-inverter`
   - **Workflow**: `publish.yml`
   - **Environment**: leave empty

5. Select **Create**.

The repository is public, so the policy is ready to use. For a private repository, the first workflow run must happen within 48 hours to activate the policy.

### 2. Bump the version before each release

> The repository is currently at **0.4.1**. Skip this bump for the first trusted publishing run.

The workflow publishes the version currently in `package.json`. Update it and the changelog before running:

```bash
npm version patch --no-git-tag-version
# edit CHANGELOG.md
VERSION=$(node -p "require('./package.json').version")
git add package.json package-lock.json CHANGELOG.md
git commit -m "release: v$VERSION"
git push
```

Use `minor` or `major` instead of `patch` when appropriate.

### 3. Run the workflow

1. Open the repository on GitHub.
2. Go to **Actions** → **Publish extension**.
3. Select **Run workflow** → branch `main` → **Run workflow**.

The workflow:

- installs dependencies with `npm ci`;
- runs `npm test`;
- publishes with `npx @vscode/vsce publish --oidc`.

No PAT or Azure DevOps token is used.

### 4. Verify

Extension page:

```text
https://marketplace.visualstudio.com/items?itemName=teilorbarcelos.git-stage-inverter
```

Install:

```bash
code --install-extension teilorbarcelos.git-stage-inverter
```

If you previously installed a local build with another publisher ID, uninstall it first:

```bash
code --uninstall-extension your-publisher.git-stage-inverter
```

Then reload VS Code.

## Option B — Manual VSIX upload

1. Build the package:

   ```bash
   npm test
   npm run package
   ```

2. Open <https://marketplace.visualstudio.com/manage>.
3. Choose **Publish extensions** → **Visual Studio Code**.
   - Do not choose **Visual Studio** or **Azure DevOps**; those are different products.
4. Upload the generated `.vsix` file, for example `git-stage-inverter-0.4.1.vsix`.
5. Wait for Marketplace validation.

The `.vsix` uses the publisher ID from `package.json`; it must match the publisher selected in the upload flow.

## Option C — PAT (legacy, not recommended)

PATs still work for now, but global PATs are retired on December 1, 2026. Prefer Option A.

If you must use a PAT:

1. Create a free Azure DevOps organization at <https://dev.azure.com>.
2. Create a Personal Access Token with:
   - **All accessible organizations**;
   - **Marketplace → Manage** scope.
3. Log in and publish:

   ```bash
   npx vsce login teilorbarcelos
   npx vsce publish
   ```

## Troubleshooting

- **OIDC publish fails**: the workflow must have `id-token: write`; the trusted publishing policy must match the repository owner, repository name, workflow filename, and environment (empty here).
- **Version already exists**: bump the version before running the workflow.
- **Publisher mismatch**: `publisher` in `package.json` must be exactly `teilorbarcelos`.
- **Workflow not found**: the policy expects `.github/workflows/publish.yml` on the default branch.
- **Token expired**: the Marketplace session token is valid for 15 minutes; the workflow job is short.
- **Private repository**: run the workflow within 48 hours after creating the policy to activate it.
- **Remote environments**: install the extension on the remote host in Remote-SSH/Dev Containers.

Never commit a PAT or any other secret.

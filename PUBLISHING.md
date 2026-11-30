# Publishing Git Stage Inverter

This document describes how to publish the extension to the VS Code Marketplace.

Current extension ID:

```text
teilorbarcelos.git-stage-inverter
```

## 1. Create the publisher

1. Open <https://marketplace.visualstudio.com/manage> and sign in with your Microsoft account.
2. Create a publisher with the ID **`teilorbarcelos`**.
   - If you prefer a different ID, update `publisher` in `package.json` and the install command in `README.md` first.
   - The publisher ID is permanent and becomes the first part of the extension ID.
3. The publisher page should become available at:

```text
https://marketplace.visualstudio.com/publishers/teilorbarcelos
```

## 2. Create a Personal Access Token (PAT)

1. Open <https://dev.azure.com> → **User settings** → **Personal access tokens**.
2. Create a token.
3. Choose **All accessible organizations**.
4. Under **Scopes**, select **Custom defined** → **Marketplace** → **Manage**.
5. Copy the token; it is shown only once.

## 3. Check the package

```bash
npm install
npm test
npm run package
```

`npm test` runs the Git integration tests and the extension smoke test. `npm run package` creates `git-stage-inverter-0.4.0.vsix`.

The `.vsix` file is ignored by Git.

## 4. Log in and publish

```bash
npx vsce login teilorbarcelos
```

Paste the PAT when prompted. Then publish the current version:

```bash
npm run publish
```

Or:

```bash
npx vsce publish
```

The Marketplace usually validates and lists the extension within a few minutes.

## 5. Verify

Extension page:

```text
https://marketplace.visualstudio.com/items?itemName=teilorbarcelos.git-stage-inverter
```

Install from the command line:

```bash
code --install-extension teilorbarcelos.git-stage-inverter
```

If you previously installed a local build with a different publisher ID, uninstall it first:

```bash
code --uninstall-extension your-publisher.git-stage-inverter
```

Then reload VS Code.

## 6. Publish updates

Update `CHANGELOG.md` and run one of:

```bash
npx vsce publish patch   # 0.4.0 -> 0.4.1
npx vsce publish minor   # 0.4.0 -> 0.5.0
npx vsce publish major   # 0.4.0 -> 1.0.0
```

`vsce` updates the version in `package.json` and publishes. It may also create a Git commit and tag; use `--no-git-tag-version` if you do not want that.

## Common errors

- **401/403**: the PAT is invalid, expired, or lacks **Marketplace → Manage** with **All accessible organizations**.
- **Publisher not found**: the publisher ID in `package.json` does not match the publisher you created, or you are logged in as another publisher.
- **Version already exists**: bump the version with `patch`, `minor`, or `major`.
- **Missing repository**: `repository` is already set in `package.json`; if you change the GitHub URL, update it there too.
- **Missing icon or README**: `media/icon.png` and `README.md` are included in the package.

## Remote environments

In Remote-SSH or Dev Containers, install the extension **on the remote host** (VS Code offers “Install in SSH: …”). The extension runs in the workspace extension host because it needs the remote Git repository and files.

## Optional: Open VSX

Open VSX is used by VSCodium and Gitpod:

```bash
npx ovsx publish git-stage-inverter-0.4.0.vsix -p YOUR_OPEN_VSX_TOKEN
```

Never commit your PAT or Open VSX token.

---
name: release
description: Cut a TouchKio release from the yuri1313 fork - bump the version, tag vX.Y.Z, push to trigger the GitHub CI build, publish the draft release, and update a Pi. Use when asked to release, tag, publish a build, or update the kiosk to a new version.
---

# Releasing TouchKio

## 1. Check the tree

```bash
git status --short          # only the intended changes; never commit scripts/nav-steps.txt or stray archives
git tag --sort=-creatordate | head -3
git log --oneline origin/main..HEAD
npx --yes prettier@3 --check index.js js/*.js forge.config.js
```

## 2. Bump the version

The version lives only in `package.json`. electron-forge names the GitHub release after it, so every new
tag needs a new version: patch for fixes, minor for new features or options.

```bash
sed -i 's/"version": "OLD"/"version": "NEW"/' package.json
git add package.json && git commit -m "build: bump to NEW"
git tag -a vNEW -m "vNEW: <one-line summary>"
```

Commit the feature or fix separately from the bump. End commit messages with the attribution line the
session asks for.

## 3. Push (starts CI)

```bash
git push origin main vNEW
```

The `Release` workflow runs on `v*` tags and publishes arm64 and x64 `.deb` and `.zip` files using the
`GH_TOKEN` repository secret. Pushing needs an SSH key or credentials for `yuri1313/touchkio`. If this
machine has none, ask the user to run it as `! git push origin main vNEW`.

## 4. Publish the draft

`forge.config.js` sets `draft: true`. When CI finishes, open github.com/yuri1313/touchkio/releases and
publish the draft. Until then `install.sh` and the in-app updater can't see it.

## 5. Update a Pi

```bash
bash <(wget -qO- https://raw.githubusercontent.com/yuri1313/touchkio/main/install.sh) update
dpkg-query -W touchkio      # installed version, works anywhere
touchkio --version          # works over SSH and while running, from 1.7.1 on
journalctl --user -u touchkio.service -f
```

`update` keeps `~/.config/touchkio/Arguments.json` and restarts `touchkio.service`.

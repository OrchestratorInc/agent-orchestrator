# Repair installer for macOS

A `.pkg` that replaces a broken app on Macs that can't update themselves. **Users can't get it yet:** the script is here, but the conductor doesn't sign or publish it.

## What it does

It replaces `/Applications/Agent Orchestrator.app` with macOS Installer. It doesn't use the app's updater, download anything or touch anyone's data. It's an extra file in a release, so the ZIP and the update feeds are still needed. It doesn't add a repair button to old versions.

- **Quit the app first.** If its updater (ShipIt) is still running, the repair has to wait: restart the Mac and run it before opening the app.
- The installer never stops other programs and never runs at the same time as ShipIt.
- Afterwards, open the app as usual.
- It doesn't guess. An app in another folder, or one whose details can't be read or don't match, needs help from support.

## Build it

The conductor runs this, with its own keychain:

```bash
node public/frontend/scripts/build-mac-repair-installer.mjs \
  --app '/path/to/Agent Orchestrator.app' \
  --output '/path/to/dist/Agent.Orchestrator-repair-arm64.pkg' \
  --identity "$APPLE_INSTALLER_SIGNING_IDENTITY" \
  --keychain-profile AO_REPAIR_NOTARY
```

- The app has to be signed, notarized and stapled already. The script checks it with `verify-mac-artifact.sh`.
- The package needs a **Developer ID Installer** certificate. The app and DMG use a different one, **Developer ID Application**.
- The script won't overwrite a file. It checks the app, the copy and the unpacked package before it notarizes.
- Unsigned packages are for testing only.

Neither this command nor CI publishes anything.

## Before users can have it

The conductor has to:

1. Import the Installer certificate and set up its notarization profile. The keys stay in the conductor. When this was written, it had only the Application certificate.
2. Run the script from the pinned source, after each app is signed, notarized and stapled. Build each channel and architecture on purpose. Never replace the stable download with a nightly repair.
3. Include the package in its file list, checks, checksums and publishing, and allow time for the extra notarization.
4. Put a direct link for each architecture on the website and in the announcement, only after the file is published and checked.

## Test a signed one first

An unsigned build and the unit tests prove only that the package is put together correctly. Test a signed one on separate Macs or VMs, on Apple silicon and Intel:

- Upgrade from stable 0.12.10 and 0.12.11 and from the nightly builds people reported. The app should open at the right version with its data intact.
- Repair the same version with damaged files.
- It should refuse a newer installed version, the wrong architecture, a different app, and a symlink.
- It should refuse while the app or its ShipIt is running, including when quitting the app starts an update. The repair must not race that update.
- Check the package's signature, Gatekeeper and staple with `verify-mac-artifact.sh`. Check the unpacked and installed apps with it too. Never run an unsigned package on someone's Mac.
- The repaired app should be able to update normally afterwards, including file ownership.

Also test the normal update from the old version. The repair is only for installs that can't do that.

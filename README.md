# Home Assistant portable

Single cross-platform DSH plugin for Windows and macOS. It consolidates the former local Home Assistant manager, connection helper and sidebar panel.

## Security and portability

- HA token and SSH password are stored as DSH credential references (`HA_PORTABLE_TOKEN`, `HA_PORTABLE_SSH_PASSWORD`), never in plugin config or exported JSON.
- Password SSH uses `ssh2` and SHA256 host fingerprint validation; unknown host fingerprints are rejected.
- SSH private key mode uses native OpenSSH and a verified `known_hosts` file.
- Exported connection config is allowlisted and contains no credentials. Import previews and fills the form; it never saves or connects automatically.
- The package contains no machine-specific absolute paths or HA target defaults. Enter connection details on every computer.
- Existing separate local plugins can remain installed until this package is tested. Avoid enabling duplicate tools/panels simultaneously.

## Install on macOS

1. Install the same or a compatible DSH version (this package requires DSH >=0.3.0-rc.2 and <0.4.0).
2. Download `local-dsh-home-assistant-portable-1.0.3.tgz` from the GitHub Release.
3. Ask the DSH assistant to install the absolute archive path with `plugin_manager` (`install_bundle`), or use `dsh --profile desktop plugin add /absolute/path/to/local-dsh-home-assistant-portable-1.0.3.tgz`. A local file picker is not present in every Desktop version. Follow the installation result and restart DSH if requested. Runtime dependencies require registry access; never approve install scripts without checking their purpose.
4. Open **Home Assistant manager** in the sidebar and enter the LAN URL and installation type.
5. Enter the HA administrator long-lived access token. For SSH, enable it, set host/port/user and select password or key authentication. Password auth requires a verified SSH SHA256 fingerprint. Save, then separately test HA API and SSH.
6. To migrate non-secret settings, export JSON on the old computer and import it on the Mac, review it and click Save. Re-enter HA token and SSH password on the Mac; they are intentionally not exported.

The Mac must be able to reach the HA host (for a LAN-only target, connect to the home network/VPN). A local network firewall must allow traffic. Key mode requires the Mac's absolute key and known_hosts paths; paths are local to that Mac.

## Configuration format

See `macOS-使用说明.md`. No profile YAML editing or shared Windows drive paths are required.

## Limits

Password SSH currently negotiates an Ed25519 host key. Verify its SHA256 fingerprint through a trusted connection. Key authentication uses the system OpenSSH client. Built-in Docker backup/update scripts require remote Python 3.12+; Compose update also requires Docker Compose v2. Older or non-Compose hosts need an explicit maintenance plan through the SSH tool. No devices or containers are changed by installing this plugin or saving connection settings.

## Verification and license

The author confirmed connection settings and operation on Windows and macOS with version 1.0.3. Automated tests were run on Windows using the DSH Electron runtime; POSIX-only filesystem tests are skipped on Windows. Contributions and reproducible issue reports are welcome. Licensed under MIT; see LICENSE. ssh2 and other third-party dependencies retain their own licenses.

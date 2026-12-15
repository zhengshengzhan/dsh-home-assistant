# Changelog

## 1.0.3

- Combine HA API tools, SSH maintenance and connection settings into one DSH bundle.
- Resolve the running DSH installation without fixed Windows paths.
- Store HA tokens and SSH passwords in the local DSH credential store.
- Import and export allowlisted non-secret connection settings.
- Verify SSH host fingerprints and retain maintenance approval checks.
- Register routes and tools through disposable effects so saving settings can reload the plugin.
- Windows and macOS operation confirmed by the author; automated tests were run on Windows.

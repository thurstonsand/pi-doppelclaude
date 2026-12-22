# Release

`pi-doppelclaude` publishes to npm and GHCR from GitHub Actions when a stable `v*` tag is pushed.

## Versions and the changelog

Every package.json on `main`, and the Pi Roam plugin's `plugin.json`, carries the version of the latest release, and packages here pin each other at that same version. `roam-doppelclaude` is versioned with the rest but not published. `CHANGELOG.md` has one `## [Unreleased]` section at the top, then `## [X.Y.Z] - YYYY-MM-DD` sections, newest first. pi reads those headings from the copy that pi-doppelclaude ships to show what changed after an update.

`mise run lint:release`, part of `mise run check` and CI, fails when a heading other than `## [Unreleased]` breaks that format, when the versions do not strictly descend, or when the newest release does not match every one of those manifests.

Versions follow semantic versioning: a release with any new feature (an `Added` entry), a raised Node, OS, or other non-Pi floor, or anything breaking is at least minor, and breaking is major from 1.0 on. Users are assumed to run the latest Pi, so a raised Pi floor with no user-facing change is a patch. Patch also covers fixes and dependency updates.

## Release flow

1. Review `## [Unreleased]` in `CHANGELOG.md` and commit any edits to `main`.
2. Push `main` and wait for its CI to pass.
3. Run `mise run release X.Y.Z`.
4. The `Release` and `Container image` workflows check that the tag, every manifest and the changelog's newest release agree, then run CI and publish: npm with the `latest` dist-tag and provenance, and the container image as `X.Y.Z` and `latest`.

`mise run release X.Y.Z` refuses unless it runs on a clean `main` that matches `origin/main` with CI and every other push-triggered run on HEAD green, `## [Unreleased]` has entries, and `X.Y.Z` is greater than the newest release. It then moves Unreleased's entries under `## [X.Y.Z] - <today>`, leaves an empty `## [Unreleased]`, writes `X.Y.Z` into every manifest and the lockfile, commits `chore(release): X.Y.Z`, creates the annotated tag `vX.Y.Z` with that section as its body, and pushes `main` and the tag together.

## Release note extraction

`scripts/extract-release-notes.sh vX.Y.Z` prints the changelog section of a release, heading included. The release task uses it for the tag body.

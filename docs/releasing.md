# Releasing the Windows app

A release is a GitHub release of the repository named `Saldo <version>`, with
the Windows installer `Saldo-Setup-<version>-x64.exe` and `SHA256SUMS.txt`
attached and the notes from `docs/releases/<version>.md`. It is made by
pushing the tag `v<version>`: the **Release** workflow
(`.github/workflows/release.yml`) checks the tagged source, runs the whole of
CI on it, builds the installer, and publishes the release.

This page is the procedure for an agent session or a person asked to "create a
release". **Publish only when the owner asks for a release, each time.** A
request to finish or merge a change is not a request to release it.

The repository is private for now: only people with access to it can see the
Releases page or download an installer.

## What the workflow does

1. **source** (Linux): the tagged commit is on `main`, and
   `node scripts/dev/release.mjs check --tag v<version>` passes: the tag is
   exactly `v` and the version; the root and every workspace `package.json`,
   every pin one `@saldo` package has on another, and `package-lock.json` carry
   that version; and its notes file exists and is not empty. A version with a
   suffix, such as `0.2.0-beta.1`, is a prerelease.
2. **validation**: all of `ci.yml`, called with `release: true` so its
   Windows job runs on the tag push too: the Linux suites, end-to-end tests and
   desktop self-test, then on Windows every unit suite, the installer, the
   packaged app's self-test and the install, run and uninstall check. The
   installer that job uploads is the one published.
3. **publish** (Linux, the only job that can write to the repository):
   `node scripts/dev/release.mjs publish`. It requires the downloaded artifact
   to be exactly `Saldo-Setup-<version>-x64.exe`, writes `SHA256SUMS.txt`, and
   checks that the tag still names the commit the run built. It creates the
   release as a draft with both files, waits until GitHub reports a SHA-256
   for each that matches the one computed in the job, and only then publishes
   it. A published release is never replaced or edited: if one exists for the
   tag with the same files, the job says so and stops; with other files, it
   fails. A draft left by an earlier failed attempt is deleted and made again,
   since nobody can download from a draft.

A pull request that changes the pipeline (the workflow, `ci.yml`,
`scripts/dev/release.mjs`, its test, or `electron-builder.yml`) runs the same
workflow as a **dry run**: everything except the tag check and the calls to
GitHub Releases. Its summary lists the files a release would carry, their
checksums and the notes. Run one by hand on any branch with
`gh workflow run release.yml --ref <branch>`. CI's own `test (Node 22, full)`
job runs `npm run release:check` on every change, so `main` always has one
version and notes for it.

## Creating a release

The commands assume `origin` is the GitHub repository `andrepaim/saldo`; use
the name your checkout gives it. Work in a clean worktree of the current
`main`.

### 1. Choose the version

List every version tag ever pushed, failed attempts included, and the
releases, drafts and prereleases included:

```bash
git fetch origin --tags
git ls-remote --tags origin 'v*'
gh release list
```

The new version must be higher than all of them; `release.mjs set` refuses
one that is not higher than the current version. While Saldo is below 1.0,
raise the minor number (`0.2.0`) for new features and the patch number
(`0.2.1`) for fixes only. Add a suffix (`0.2.0-beta.1`) for a build to try
before calling it a release; it is published as a prerelease.

### 2. Set it and write the notes

```bash
git switch -c release-0.2.0 origin/main
npm run release:set -- 0.2.0
```

That writes the version into the root and every workspace `package.json`,
the internal pins and `package-lock.json` (the same lockfile
`npm install --package-lock-only` writes). The installer, Settings' **About
Saldo** and `saldo --version` all take the version from there.

Then write `docs/releases/0.2.0.md`. It is shown on the Releases page, for the
person who installs the app, not for developers:

- Start with what changed for them. Read what went in since the last release
  (`git log --oneline v0.1.0..origin/main`, and the pull requests) and keep
  what a user would notice.
- Say what they need, how to install or update, how to check the download
  against `SHA256SUMS.txt`, and the known limits. `docs/releases/0.1.0.md` has
  each of these.
- Check every claim against the code or `docs/desktop.md`. Do not claim what
  was not tested: CI installs on a clean machine and uninstalls, but does not
  install over an earlier version, so say only what someone checked by hand
  about updating.
- Links in the notes are absolute, to the tag
  (`https://github.com/andrepaim/saldo/blob/v0.2.0/docs/desktop.md`), because
  the Releases page does not resolve relative ones.
- Never write real names, places, amounts or other data from a real ledger.

`npm run release:check` passes once the notes exist.

### 3. Pull request

Commit the version and the notes (for example "Release 0.2.0") and open a pull
request. Wait until its CI passes, the Windows job included. Its
`saldo-windows-installer` artifact is a build of this exact source, worth
trying before the release if the change calls for it.

### 4. Merge and wait for main

Fast-forward `main` to the pull request's head, as for every change. Then wait
for the CI run of the push to `main` on that commit to pass:

```bash
sha=$(git rev-parse HEAD)            # the pull request's head, now main
gh run list --workflow ci.yml --branch main --limit 5 --json headSha,status,conclusion,databaseId
gh run watch <run id> --exit-status
```

A green pull request run is not enough: the tag goes on the commit `main` has.

### 5. Tag and push the tag

Make sure the tag is unused, that `origin/main` is the commit you checked and
that it carries the version:

```bash
git fetch origin main --tags
test "$(git rev-parse origin/main)" = "$sha"
git ls-remote --tags origin v0.2.0      # prints nothing
git switch --detach "$sha" && node scripts/dev/release.mjs check --tag v0.2.0
git tag -a v0.2.0 "$sha" -m "Saldo 0.2.0"
git push origin refs/tags/v0.2.0
```

Push only that tag (never `--tags`). The workflow that runs is the
`release.yml` of the tagged commit.

### 6. Watch the workflow

```bash
gh run list --workflow release.yml --limit 3
gh run watch <run id> --exit-status
```

It takes about as long as a pull request's CI, a little over twenty minutes.

### 7. Verify the release

```bash
gh release view v0.2.0 --json name,tagName,isDraft,isPrerelease,assets
gh api repos/andrepaim/saldo/releases/tags/v0.2.0 --jq '.assets[] | [.name, .size, .digest] | @tsv'
mkdir -p ~/saldo-release-check/v0.2.0 && cd ~/saldo-release-check/v0.2.0
gh release download v0.2.0
sha256sum --check SHA256SUMS.txt
diff <(gh release view v0.2.0 --json body --jq .body) <(git show v0.2.0:docs/releases/0.2.0.md)
```

The release must be published (not a draft), a prerelease exactly when the
version has a suffix, titled `Saldo 0.2.0`, with exactly the two files, each
digest equal to the checksum in `SHA256SUMS.txt`, and the notes of the tag
(the `diff` may differ only in the final newline). Report the release's
address, the version, the commit and the run.

## When something fails

A tag is never moved, deleted to be pushed again, or reused, and a published
release is never edited or replaced. When a version cannot be published as it
is, it is abandoned and the fix goes out as the next version, through this
whole procedure.

- **source fails** (the tag is not on `main`, or the version, the pins, the
  lockfile or the notes disagree): nothing was built. Fix the cause in a pull
  request and release the next version.
- **validation fails**: if it is a flaky test, re-run the failed jobs
  (`gh run rerun <run id> --failed`); the publish job runs after them. If it is
  a real failure, fix it and release the next version.
- **publish fails** before the release is published: re-run the failed jobs.
  The new attempt deletes the draft the failed one may have left and makes it
  again. The installer artifact is kept for seven days; after that, re-run all
  the jobs, which builds the same tagged source again.
- **publish fails** on a published release with other files, or the checks of
  step 7 fail: stop and tell the owner. Do not edit the release.

## What a release costs

Measured on recent runs: the Windows job takes 17 to 19 minutes, which count
double on this private repository, and the Linux jobs about 20 minutes in all.
A release run is therefore about an hour of billed minutes, and so is the
release's pull request. A dry run costs the same, which is why it runs only
for pull requests that change the pipeline.

## Not part of a release yet

- The installer is not code-signed, and the app has no update check: users
  download each version from the Releases page.
- Only the Windows x64 installer is published; the command-line tool is used
  from a checkout ([README](../README.md#set-it-up-with-your-bank)).

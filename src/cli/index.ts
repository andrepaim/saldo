#!/usr/bin/env node
// The repository's `saldo` bin (an `npm link` of the root package points here).
// It keeps the built path it had before the workspace split and runs the full
// command set from @saldo/web.
import "@saldo/web/cli/index";

default:
  @just --list

setup-hooks:
  git config core.hooksPath scripts/hooks

fmt:
  ./node_modules/.bin/biome format --write .

fmt-check:
  ./node_modules/.bin/biome format .

lint:
  ./node_modules/.bin/biome lint --error-on-warnings .

typecheck:
  npm run typecheck

structure:
  node scripts/check-structure.mjs

build:
  npm run build

package-plugin: build
  node apps/obsidian-plugin/scripts/package-release.mjs

package-worker: build
  node apps/worker/scripts/package-release.mjs

test:
  ./node_modules/.bin/vitest run

validate-pr: fmt-check lint typecheck structure build test

qa-local: build
  QA_TARGET=local ./node_modules/.bin/vitest run --config apps/qa-harness/vitest.e2e.config.ts

qa-staging: build
  QA_TARGET=staging ./node_modules/.bin/vitest run --config apps/qa-harness/vitest.e2e.config.ts

qa-release-gate:
  node apps/qa-harness/scripts/run-release-gate.mjs

qa-staging-gate:
  QA_TARGET=staging node apps/qa-harness/scripts/run-release-gate.mjs --require-staging

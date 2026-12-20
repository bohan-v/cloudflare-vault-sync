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

test:
  ./node_modules/.bin/vitest run

validate-pr: fmt-check lint typecheck structure build test

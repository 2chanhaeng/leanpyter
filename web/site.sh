#!/usr/bin/env bash
# Builds a JupyterLite site from the bundle of build.sh, the labextension of jupyterlite/, the
# example notebooks of examples/, and the JupyterLab settings of overrides.json, or serves it for
# local development. See README.md.
#
# Usage: web/site.sh        build the site anew (or `mise run web:site`)
#        web/site.sh serve  serve the site with jupyterlite/scripts/serve.ts until interrupted,
#                           building it first unless it holds the current bundle, labextension,
#                           examples, and overrides.json (or `mise run web:serve`)
#
# Both build the bundle with build.sh first if there is none, which needs Docker. The labextension
# must be built (`mise run jupyterlite:build`, which both tasks run first).
#
# Environment:
#   LEANPYTER_WEB_BUILD_DIR  work directory (default: .lake/build/wasm)
#   LEANPYTER_WEB_BUNDLE     bundle directory (default: <work>/bundle)
#   LEANPYTER_WEB_SITE       site directory to write, replacing it (default: <work>/site)
#   LEANPYTER_WEB_PORT       port that `serve` listens on, on 127.0.0.1 (default: 8000)
set -euo pipefail

# Where the bundle's manifest is, and where a site holds the bundle, the labextension, the
# notebooks, and the JupyterLab page; see jupyterlite/README.md.
MANIFEST=leanpyter-bundle.json
SITE_BUNDLE=leanpyter
SITE_EXTENSION=extensions/@leanpyter/jupyterlite-kernel
SITE_CONTENTS=files
LAB_PAGE=lab/index.html
# The defaults that the site gives JupyterLab's settings (here, the theme follows the system's
# color scheme): this file beside the script, which jupyter lite build reads from the lite dir and
# copies to the site.
OVERRIDES=overrides.json
DEFAULT_PORT=8000

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
lite=$repo/jupyterlite
labextension=$lite/jupyterlite_leanpyter_kernel/labextension
examples=$repo/examples
overrides=$here/$OVERRIDES
port=${LEANPYTER_WEB_PORT:-$DEFAULT_PORT}

log() { printf '==> [%4d s] %s\n' "$SECONDS" "$*"; }
die() {
  printf 'web/site.sh: %s\n' "$*" >&2
  exit 1
}

# A path made absolute against the working directory, as build.sh reads it.
absolute() {
  case $1 in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$PWD" "$1" ;;
  esac
}

# Refuses to replace anything but a site or an empty directory, such as a mistyped
# LEANPYTER_WEB_SITE.
check_site_dir() {
  if [ -e "$site" ] && [ ! -f "$site/jupyter-lite.json" ] && [ -n "$(ls -A "$site")" ]; then
    die "$site is not a JupyterLite site; not replacing it (set LEANPYTER_WEB_SITE to another directory)"
  fi
}

# Builds the bundle with build.sh unless there is one.
ensure_bundle() {
  if [ -f "$bundle/$MANIFEST" ]; then
    return
  fi
  if ! docker info > /dev/null 2>&1; then
    die "there is no bundle at $bundle, and Docker, which web/build.sh needs to build one, is not running or not installed; start Docker and run this again, or set LEANPYTER_WEB_BUNDLE to a built bundle"
  fi
  log "no bundle at $bundle; building it with web/build.sh"
  LEANPYTER_WEB_BUNDLE=$bundle "$here/build.sh"
}

# Builds the site in a directory beside it and then puts it in place, so that a failed build
# leaves the previous site. The addon checks and copies the bundle (jupyterlite/README.md).
build_site() {
  check_site_dir
  ensure_bundle
  log "installing the kernel's package into jupyterlite/.venv"
  (cd "$lite" && uv sync --quiet --reinstall-package jupyterlite-leanpyter-kernel)
  mkdir -p "$(dirname "$site")"
  work=$(mktemp -d "$(dirname "$site")/.$(basename "$site").XXXXXX")
  trap 'rm -rf "$work"' EXIT
  log "building the site $site"
  # The work directory is the lite dir and holds only a copy of overrides.json, so no other
  # configuration is read from the checkout, and the build's state goes away with it. The copy is
  # how the overrides get in: jupyterlite-core 0.9 accepts --settings-overrides but ignores it.
  cp "$overrides" "$work/$OVERRIDES"
  (cd "$work" && "$lite/.venv/bin/jupyter" lite build --LeanpyterAddon.bundle_dir="$bundle" \
    --contents "$examples" --output-dir "$work/site")
  rm -rf "$site"
  mv "$work/site" "$site"
  rm -rf "$work"
  trap - EXIT
}

# Whether the site holds the bundle, the labextension, the examples, and overrides.json as they
# are now. The manifest lists the SHA-256 of every other file of the bundle, so comparing manifests
# compares bundles. The installed labextension also has the package's install.json, and jupyter
# lite build leaves out JupyterLab's checkpoints. The site's copy of overrides.json is what jupyter
# lite build merged into the settingsOverrides of its jupyter-lite.json, which nothing else in the
# lite dir sets.
site_is_current() {
  [ -f "$site/$LAB_PAGE" ] &&
    cmp -s "$bundle/$MANIFEST" "$site/$SITE_BUNDLE/$MANIFEST" &&
    diff -rq -x install.json "$labextension" "$site/$SITE_EXTENSION" > /dev/null &&
    diff -rq -x .ipynb_checkpoints "$examples" "$site/$SITE_CONTENTS" > /dev/null &&
    cmp -s "$overrides" "$site/$OVERRIDES"
}

serve_site() {
  case $port in
    '' | *[!0-9]*) die "LEANPYTER_WEB_PORT is $port, not a port number" ;;
  esac
  if site_is_current; then
    log "the site $site holds the current bundle, labextension, examples, and overrides.json"
  else
    build_site
  fi
  exec node "$lite/scripts/serve.ts" "$site" --port "$port"
}

build_dir=$(absolute "${LEANPYTER_WEB_BUILD_DIR:-$repo/.lake/build/wasm}")
bundle=$(absolute "${LEANPYTER_WEB_BUNDLE:-$build_dir/bundle}")
site=$(absolute "${LEANPYTER_WEB_SITE:-$build_dir/site}")
case ${1:-build} in
  build) build_site ;;
  serve) serve_site ;;
  *) die "usage: web/site.sh [serve]" ;;
esac

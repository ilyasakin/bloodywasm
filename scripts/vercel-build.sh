#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

WEB_DIR="$ROOT/web"
ASSETS_DIR="$WEB_DIR/assets"
WASM_OUT="$WEB_DIR/bloodywasm.wasm"

mkdir -p "$ASSETS_DIR"

# Detect Blood compiler if available on PATH (or $HOME/.blood/bin when not in
# Vercel / minimal-PATH prebuilt mode).
BLOOD_BIN=""
if [ "${BLOOD_SKIP_BUILD:-0}" != "1" ]; then
  if command -v blood >/dev/null 2>&1; then
    BLOOD_BIN="$(command -v blood)"
  elif [ "${VERCEL:-}" != "1" ] && [ -n "${HOME:-}" ] && [ -x "$HOME/.blood/bin/blood" ]; then
    case ":$PATH:" in
      *":/usr/local/bin:"*|*":/opt/homebrew/bin:"*|*":$HOME/.blood/bin:"*)
        export PATH="$HOME/.blood/bin:$PATH"
        BLOOD_BIN="$HOME/.blood/bin/blood"
        ;;
    esac
  fi
fi

if [ -n "$BLOOD_BIN" ]; then
  echo "[vercel-build] Found blood compiler ($BLOOD_BIN); building release bloodywasm.wasm ..."
  sh "$ROOT/scripts/build.sh" --release
  if [ ! -s "$ROOT/dist/bloodywasm.wasm" ]; then
    echo "[vercel-build] ERROR: dist/bloodywasm.wasm missing or empty after build" >&2
    exit 1
  fi
  cp "$ROOT/dist/bloodywasm.wasm" "$WASM_OUT"
  chmod 644 "$WASM_OUT"
  echo "[vercel-build] Updated web/bloodywasm.wasm from dist/bloodywasm.wasm"
else
  echo "[vercel-build] blood compiler not installed; using prebuilt web/bloodywasm.wasm"
  if [ ! -s "$WASM_OUT" ]; then
    echo "[vercel-build] ERROR: web/bloodywasm.wasm is missing or empty" >&2
    exit 1
  fi
fi

# Ensure required brand image assets exist in web/assets/
for img in bloodywasm-banner.png bloodywasm-icon.png; do
  if [ ! -s "$ASSETS_DIR/$img" ]; then
    if [ -s "$ROOT/docs/assets/$img" ]; then
      cp "$ROOT/docs/assets/$img" "$ASSETS_DIR/$img"
      echo "[vercel-build] Copied docs/assets/$img -> web/assets/$img"
    else
      echo "[vercel-build] ERROR: missing required asset $img" >&2
      exit 1
    fi
  fi
done

# Verify all required static playground artifacts exist and are non-empty
for required in index.html app.js styles.css crimson-fluid.js bloodywasm.wasm; do
  if [ ! -s "$WEB_DIR/$required" ]; then
    echo "[vercel-build] ERROR: missing or empty web/$required" >&2
    exit 1
  fi
done

echo ""
echo "[vercel-build] Ready: web/ static output summary"
for f in \
  "$WEB_DIR/index.html" \
  "$WEB_DIR/styles.css" \
  "$WEB_DIR/app.js" \
  "$WEB_DIR/crimson-fluid.js" \
  "$WEB_DIR/bloodywasm.wasm" \
  "$ASSETS_DIR/bloodywasm-icon.png" \
  "$ASSETS_DIR/bloodywasm-banner.png"; do
  sz="$(wc -c < "$f" | tr -d '[:space:]')"
  rel="${f#"$ROOT/"}"
  printf "  %-36s %9s B\n" "$rel" "$sz"
done

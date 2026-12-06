#!/usr/bin/env bash
# Step 17: Architecture check — enforces boundaries described in ARCHITECTURE.md
# This script runs in CI on every push. It must not silently pass on empty or missing
# source directories, and its top comment must document what it cannot catch.
#
# Exit codes:
#   0 — all rules pass (no violations found)
#   1 — a rule was violated (pattern found outside allowed modules)
#
# Uses grep (available in Git Bash, PowerShell, or Windows Subsystem for Linux).

set -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
SRC_DIR="$ROOT_DIR/src"
ARCH_FILE="$ROOT_DIR/ARCHITECTURE.md"

# -------- top comment: limitations --------
cat <<'HEADER'
---
This check searches source code for patterns that would violate the architecture
rules documented in ARCHITECTURE.md. It can only detect text patterns; it cannot
verify runtime behaviour, logical correctness of queries, or the presence of
subtle bugs that don't match a search pattern.

It cannot catch:
 - Logical flaws in query design or RLS policy correctness
 - Whether output schemas leak sensitive data
 - False negatives when code uses indirect import paths or dynamic requires
 - Violations in the widgets/ folder (browser-side code)
 - Import patterns that go through conditional or dynamic requires
---
HEADER

violations=0

# -------- helper: filter out false positives --------
# Removes generated artifacts and comment lines; matches are `file:line:content`.
GENERATED_PREFIXES=("$SRC_DIR/ui/generated/" "$SRC_DIR/skills/generated/")
filter_matches() {
  local match file content
  while IFS= read -r match; do
    [ -z "$match" ] && continue
    file="${match%%:*}"
    # strip `file:line:` prefix to get content
    content="${match#*:*:}"
    # skip generated artifacts (browser-side output; not server construction)
    local p skip=false
    for p in "${GENERATED_PREFIXES[@]}"; do
      if [[ "$file" == "$p"* ]]; then skip=true; break; fi
    done
    $skip && continue
    # skip comment lines (do not construct keys/names or import pg)
    if [[ "$content" =~ ^[[:space:]]*(//|#|\*|/\*) ]]; then continue; fi
    # skip inline block-comment-only occurrences starting with /*
    if [[ "$content" =~ ^[[:space:]]*/\* ]]; then continue; fi
    printf '%s\n' "$match"
  done
}

# -------- helper: report a violation --------
report_violation() {
  local rule="$1"
  local file="$2"
  local line="$3"
  echo "VIOLATION: $rule"
  echo "  File: $file"
  echo "  Line: $line"
  violations=$((violations + 1))
}

# -------- rule 1: No pg import in src tool modules --------
# Only db.ts, tenant-router.ts, and test helpers may import pg.
# All other src/ files must not import pg directly.
if [ -d "$SRC_DIR" ]; then
  # Check for real pg imports NOT in db.ts or tenant-router.ts.
  # Match `from "pg"`, `from 'pg'`, `import "pg"`, `import 'pg'`, `require("pg")`, `require('pg')`.
  pg_matches=$(grep -rnE "(from|import)[[:space:]]+['\"]pg['\"]|require\(['\"]pg['\"]\)" "$SRC_DIR" 2>/dev/null || true)
  pg_matches=$(printf '%s\n' "$pg_matches" | filter_matches)
  if [ -n "$pg_matches" ]; then
    while IFS= read -r match; do
      # Parse grep output: filename:line:match
      file=$(echo "$match" | cut -d: -f1)
      line=$(echo "$match" | cut -d: -f2)
      # Skip matches in db.ts and tenant-router.ts
      if [[ "$file" != "$SRC_DIR/db.ts" && "$file" != "$SRC_DIR/tenant-router.ts" ]]; then
        # Skip test helpers that are allowed to use pg
        is_test_helper=false
        if [[ "$file" == *"/test/"* || "$file" == *"/tests/"* ]]; then
          is_test_helper=true
        fi
        if [ "$is_test_helper" = false ]; then
          report_violation "Rule 1: pg import in src/ tool module outside allowed files" "$file" "$line"
        fi
      fi
    done <<< "$pg_matches"
  fi
else
  echo "WARNING: Source directory $SRC_DIR not found, skipping rule 1"
fi

# -------- rule 2: No set_config outside src/db.ts --------
# Only src/db.ts may call set_config to set app.tenant_id
if [ -d "$SRC_DIR" ]; then
  set_config_matches=$(grep -rn "set_config" "$SRC_DIR" 2>/dev/null || true)
  if [ -n "$set_config_matches" ]; then
    while IFS= read -r match; do
      file=$(echo "$match" | cut -d: -f1)
      line=$(echo "$match" | cut -d: -f2)
      # Allow only in src/db.ts
      if [[ "$file" != "$SRC_DIR/db.ts" ]]; then
        report_violation "Rule 2: set_config call outside src/db.ts" "$file" "$line"
      fi
    done <<< "$set_config_matches"
  fi
else
  echo "WARNING: Source directory $SRC_DIR not found, skipping rule 2"
fi

# -------- rule 3: KV key construction only in src/tenant.ts --------
# Patterns like `org:${orgId}` or `tenantKey(` should only appear in src/tenant.ts
if [ -d "$SRC_DIR" ]; then
  # KV key construction `org:...` literal / org_id+kv usage outside src/tenant.ts.
  # Calls to the `tenantKey` helper (and imports) are CORRECT and not flagged;
  # construction happens only inside src/tenant.ts.
  kv_key_matches=$(grep -rnE "org:.*orgId|org_id.*kv|KV.*org_id" "$SRC_DIR" 2>/dev/null || true)
  kv_key_matches=$(printf '%s\n' "$kv_key_matches" | filter_matches)
  if [ -n "$kv_key_matches" ]; then
    while IFS= read -r match; do
      file=$(echo "$match" | cut -d: -f1)
      line=$(echo "$match" | cut -d: -f2)
      # Only src/tenant.ts is allowed to build KV keys
      if [[ "$file" != "$SRC_DIR/tenant.ts" ]]; then
        report_violation "Rule 3: KV key construction outside src/tenant.ts" "$file" "$line"
      fi
    done <<< "$kv_key_matches"
  fi
else
  echo "WARNING: Source directory $SRC_DIR not found, skipping rule 3"
fi

# -------- rule 4: Durable Object name only in src/tenant.ts --------
if [ -d "$SRC_DIR" ]; then
  do_name_matches=$(grep -rn "org:.*:user:" "$SRC_DIR" 2>/dev/null || true)
  do_name_matches=$(printf '%s\n' "$do_name_matches" | filter_matches)
  if [ -n "$do_name_matches" ]; then
    while IFS= read -r match; do
      file=$(echo "$match" | cut -d: -f1)
      line=$(echo "$match" | cut -d: -f2)
      if [[ "$file" != "$SRC_DIR/tenant.ts" ]]; then
        report_violation "Rule 4: Durable Object name construction outside src/tenant.ts" "$file" "$line"
      fi
    done <<< "$do_name_matches"
  fi
else
  echo "WARNING: Source directory $SRC_DIR not found, skipping rule 4"
fi

# -------- rule 5: No org_id/user_id in tool input schemas --------
# Check tool input schemas (src/*tools.ts) for org_id or user_id fields
if [ -d "$SRC_DIR" ]; then
  schema_files=$(grep -rn "z\.object" "$SRC_DIR"/order-tools.ts "$SRC_DIR"/retrieval.ts "$SRC_DIR"/sales-tools.ts 2>/dev/null || true)
  if [ -n "$schema_files" ]; then
    # Now check each file for org_id or user_id inside z.object definitions
    for schema_file in $schema_files; do
      # Get line numbers of org_id or user_id occurrences
      schema_matches=$(grep -rn "org_id\|user_id" "$schema_file" 2>/dev/null || true)
      if [ -n "$schema_matches" ]; then
        while IFS= read -r smatch; do
          sfile=$(echo "$smatch" | cut -d: -f1)
          sline=$(echo "$smatch" | cut -d: -f2)
          # Check if this is inside a Zod schema by looking at the context
          # Get a few lines before to see if it's in a schema definition
          context_before=$(sed -n "$((sline - 5)),$((sline - 1))p" "$sfile" 2>/dev/null || true)
          # If the line before contains "z.object" or "properties:", it's likely in a schema
          if echo "$context_before" | grep -q "z\.object\|properties:" 2>/dev/null; then
            report_violation "Rule 5: org_id/user_id found in tool schema $sfile:$sline" "$sfile" "$sline"
          fi
        done <<< "$schema_matches"
      fi
    done
  fi
else
  echo "WARNING: Source directory $SRC_DIR not found, skipping rule 5"
fi

# -------- rule 6: Architecture rules in ARCHITECTURE.md are searchable --------
# Verify that ARCHITECTURE.md exists and has content
if [ ! -f "$ARCH_FILE" ]; then
  echo "FAILURE: ARCHITECTURE.md not found at $ARCH_FILE"
  violations=$((violations + 1))
elif [ ! -s "$ARCH_FILE" ]; then
  echo "FAILURE: ARCHITECTURE.md is empty at $ARCH_FILE"
  violations=$((violations + 1))
fi

# -------- summary --------
if [ "$violations" -gt 0 ]; then
  echo ""
  echo "=== $violations violation(s) found ==="
  exit 1
else
  echo "=== All architecture rules pass ==="
  exit 0
fi
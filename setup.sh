#!/usr/bin/env bash
# Sets up the Lathonia GitHub organization from this repository's config/.
# Run it on your own computer, signed in to gh as an owner of the organization.
#
#   ./setup.sh            check, show the plan, ask, then apply settings, teams, repositories, rulesets
#                         and projects
#   ./setup.sh --plan     only show what would change
#   ./setup.sh --wiki     push the generated wiki pages (after each wiki has its first page)
#
# It never creates the organization, never changes billing and never makes anything public.
set -euo pipefail
cd "$(dirname "$0")"

ORG=$(sed -n 's/^org: *//p' config/org.yaml)
MODE=apply
case "${1:-}" in
  --plan) MODE=plan ;;
  --wiki) MODE=wiki ;;
  "") ;;
  *) echo "Unknown option $1" >&2; exit 2 ;;
esac

say() { printf '\n== %s\n' "$*"; }
die() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

say "Checking tools"
command -v node >/dev/null || die "Install Node.js 22 or newer."
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || die "Node.js 22 or newer is needed."
command -v gh >/dev/null || die "Install the GitHub CLI: https://cli.github.com"
command -v git >/dev/null || die "Install git."
gh auth status >/dev/null 2>&1 || die "Sign in first: gh auth login"

scopes=$(gh api -i user 2>/dev/null | tr -d '\r' | sed -n 's/^[Xx]-[Oo][Aa]uth-[Ss]copes: //p')
for s in admin:org repo workflow project; do
  case ", $scopes," in
    *", $s,"*) ;;
    *) die "Your gh sign-in lacks the $s scope. Run: gh auth refresh -h github.com -s admin:org,repo,workflow,project" ;;
  esac
done

say "Installing and checking this repository"
npm ci --ignore-scripts --no-audit --no-fund >/dev/null
npm run --silent ci

say "What the $(sed -n 's/^plan: *//p' config/org.yaml) plan gives"
npx tsx src/cli.ts features

gh api "orgs/$ORG" --jq .login >/dev/null 2>&1 || die "The organization $ORG does not exist or you cannot see it.
Create it yourself at https://github.com/account/organizations/new (choose the plan there), then run this again."
role=$(gh api "user/memberships/orgs/$ORG" --jq .role 2>/dev/null || true)
[ "$role" = "admin" ] || die "You must be an owner of $ORG (your role: ${role:-none})."

if [ "$MODE" = wiki ]; then
  if grep -q '^plan: *free' config/org.yaml && grep -q '^repositoryVisibility: *private' config/org.yaml; then
    echo "On the Free plan private repositories have no wiki. The handbook pages are in each repository's handbook/ folder instead."
    exit 0
  fi
  out=$(mktemp -d)
  npx tsx src/cli.ts wiki --out "$out/pages"
  for dir in "$out"/pages/*/; do
    repo=$(basename "$dir")
    say "Wiki for $repo"
    if ! git clone --quiet "https://github.com/$ORG/$repo.wiki.git" "$out/$repo" 2>/dev/null; then
      echo "  The $repo wiki has no first page yet. Open https://github.com/$ORG/$repo/wiki, save the default page, then run ./setup.sh --wiki again."
      continue
    fi
    cp -R "$dir". "$out/$repo/"
    git -C "$out/$repo" add -A
    if git -C "$out/$repo" diff --cached --quiet; then
      echo "  Already up to date."
    else
      git -C "$out/$repo" commit --quiet -m "Lathonia: update generated wiki pages"
      git -C "$out/$repo" push --quiet
      echo "  Pushed."
    fi
  done
  rm -rf "$out"
  exit 0
fi

say "What would change in $ORG"
npx tsx src/cli.ts plan
npx tsx src/cli.ts projects

[ "$MODE" = plan ] && exit 0

if grep -q '^repositoryVisibility: *public' config/org.yaml; then
  printf '\nThe repositories are created PUBLIC: anyone on the internet can read their code, issues, wiki and pull requests.\n'
  printf 'Only .github-private stays private. To change this, set repositoryVisibility in config/org.yaml.\n'
fi
printf '\nThis changes the settings of %s on GitHub. Type the organization name to go ahead: ' "$ORG"
read -r answer
[ "$answer" = "$ORG" ] || die "Nothing was changed."

PLATFORM_SOURCE=${PLATFORM_SOURCE:-../platform}
extra=()
if [ -d "$PLATFORM_SOURCE/.git" ]; then
  extra=(--source "platform=$PLATFORM_SOURCE")
  echo "The web application in $PLATFORM_SOURCE goes into the new platform repository."
fi

say "Applying"
npx tsx src/cli.ts apply --confirm "$ORG" "${extra[@]}"
say "A second pass pins the gate to the commit that now holds it"
npx tsx src/cli.ts apply --confirm "$ORG"
say "Projects"
npx tsx src/cli.ts projects --confirm "$ORG"
say "Discussion categories to add by hand"
npx tsx src/cli.ts discussions
say "Done. Next: ./setup.sh --wiki once each wiki has its first page."

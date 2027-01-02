#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# What .github/workflows/release.yml decides and reports: which of
# the components with a GitHub release of their own (kwemu, graphics, kernel,
# base, distros: DIR/release.sh, tag DIR-v<YYMMDD>-<commit>) to release from
# HEAD, and whether the SDK (npm and the release v<version>, sdk-release.yml).
#
#   tools/release-plan.sh --plan [auto|all|none|COMPONENT[,COMPONENT...]]
#   tools/release-plan.sh --summary
#
# --plan changes nothing and runs locally too (RELEASE=true: as a release,
# else a dry run; SDK=true: with the SDK, which nothing else picks).
# It needs the history and the tags, and gh to read a release's index. `auto`
# (the default) picks a component
#   - without a release;
#   - with a change in its inputs (component_paths) between its newest
#     release's commit and HEAD (package.json is none: its version is the
#     SDK's, and only names a component's release);
#   - whose newest release was built with another upstream release than the
#     newest one (kernel: kwemu, base: kernel, distros: graphics).
# `none` picks none (only with SDK=true). A list picks those it names, changed
# or not. Whatever consumes a picked component is picked too: kernel after
# kwemu, base after kernel, distros after graphics. The distro images only
# boot on the base bundle while they are built, so a new base picks no
# distros, but picked distros wait for it. With
# RELEASE=true a component that has a release of this version already is left
# out, with a note.
#
# With $GITHUB_REF a tag v<version> it is a release of the SDK alone, as that
# version, whatever the arguments. Otherwise an SDK release whose tag exists
# is refused: "Re-run failed jobs" of its run finishes one that broke.
#
# Outputs ($GITHUB_OUTPUT): version, the SDK's (<package.json's version>-
# <YYMMDD>-<commit>), and component-version, the components' (without the
# first part); release; true or false under sdk and each
# component's name; reasons, JSON of why, by component; kwemu-tag, kernel-tag,
# base-tag and graphics-tag, the release that kernel, base and distros are to
# be built with: this commit's (made in this run, or there already), else the
# newest one.
#
# --summary says what became of it. It gets the workflow's `needs` as JSON in
# $NEEDS.
#
# Both print Markdown, also to $GITHUB_STEP_SUMMARY.
set -euo pipefail
shopt -s inherit_errexit   # a git failure in $(...) is not "no change"

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, release_version
cd "$root"

die() { echo "${GITHUB_ACTIONS:+::error::}tools/release-plan.sh: $*" >&2; exit 1; }
usage() { echo "usage: tools/release-plan.sh --plan [auto|all|none|COMPONENT[,COMPONENT...]] | --summary" >&2; exit 2; }
report() { tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"; }

# Upstreams before what consumes them.
components=(kwemu graphics kernel base distros)
consumed=(kwemu graphics kernel base)   # those that have a consumer
declare -A upstream=([kernel]=kwemu [base]=kernel [distros]=graphics)

# component_paths COMPONENT: git pathspecs of what its release.sh reads, but
# the documentation (*.md).
component_paths() {
	case "$1" in
	# --build: `zig build` in kwemu/, without its tests. zig_pin has the rest.
	kwemu) printf '%s\n' kwemu ':!kwemu/test' ':!kwemu/tests_*.zig' ':!kwemu/test_runner_wasm.zig' ;;
	# --build: every artifact's build script and guest/build.sh. js/ is the
	# SDK's side.
	graphics) printf '%s\n' graphics ':!graphics/js' ':!graphics/test' ':(exclude,glob)graphics/*/**/test/**' tools/env.sh tools/install-tree.sh ;;
	# --build: kernel/ and the kw_emu.h that must be the kwemu release's. What
	# only its --test reads (base/, graphics/, js/) changes no kernel.
	kernel) printf '%s\n' kernel kwemu/include/kw_emu.h tools/env.sh tools/release-index.py ;;
	# --build: base/build.sh without the test programs, what it takes from
	# graphics/ (graphics/guest/build.sh --base: the VA-API driver, kwbox's
	# GL forwarder), kernel/build.sh's datadisk and base steps with their
	# tools, and page-assets.ts. That one's split is web/scripts/kernel.ts's,
	# mostly about other things: the code that decides the bytes is kpatch.ts.
	base)
		printf '%s\n' base ':!base/src/test' \
			graphics/guest/build.sh graphics/guest/kwbox-tools.h graphics/kwva ':!graphics/kwva/test' graphics/virgl/bridge/vtest-bridge.c \
			kernel/build.sh kernel/tools/{bundle,kwdiff,kwremap,kwsparse}.mjs js/core/{kpatch,kremap,kwsparse,zero-scan}.ts \
			web/scripts/page-assets.ts tools/env.sh tools/install-tree.sh tools/release-index.py
		;;
	# --build: distros/ and tools/; the graphics files are a release's, and
	# the bundle and the SDK only boot the images.
	distros) printf '%s\n' distros tools/env.sh tools/install-tree.sh tools/release-index.py ;;
	esac
	echo ':!*.md'
}

has_tag() { git rev-parse -q --verify "refs/tags/$1" >/dev/null; }
newest_tag() { git for-each-ref --sort=-creatordate --count=1 --format='%(refname:short)' "refs/tags/$1-v*"; }

zig_pin() { git show "$1:tools/env.sh" | grep '^ZIG_'; }

# upstream_moved COMPONENT TAG: why, if its release TAG was built with another
# release of its upstream than the newest.
upstream_moved() {
	local up="${upstream[$1]:-}" index key built now
	[ -n "$up" ] || return 0
	now="$(newest_tag "$up")"
	[ -n "$now" ] || return 0
	case "$1" in
	kernel) index=kernel.json key=.kwemu.tag ;;
	base) index=base.json key=.kernel_release.tag ;;
	distros) index=build.json key=.graphics.tag ;;
	esac
	built="$(gh release download "$2" -p "$index" -O - | jq -er "$key")" || built="an unknown $up release"
	[ "$built" = "$now" ] || echo "the newest $up release is $now, $2 was built with $built"
}

# why COMPONENT: why it needs a release; nothing if it does not.
why() {
	local tag paths files n why
	tag="$(newest_tag "$1")"
	[ -n "$tag" ] || { echo "no $1 release yet"; return; }
	# Released from this commit, or from a later one (an old run started again).
	! git merge-base --is-ancestor HEAD "$tag" || return 0
	mapfile -t paths < <(component_paths "$1")
	files="$(git diff --name-only --no-renames "$tag" HEAD -- "${paths[@]}")"
	if [ -n "$files" ]; then
		n="$(wc -l <<< "$files")"
		echo "$n changed file$([ "$n" = 1 ] || echo s) since $tag: $(head -3 <<< "$files" | paste -sd' ')$([ "$n" -le 3 ] || echo " ...")"
		return
	fi
	if [ "$1" = kwemu ] && [ "$(zig_pin "$tag")" != "$(zig_pin HEAD)" ]; then
		echo "the Zig pin in tools/env.sh changed since $tag"
		return
	fi
	why="$(upstream_moved "$1" "$tag")"
	echo "$why"
}

plan() {
	local selection="${1:-auto}" release="${RELEASE:-false}" sdk="${SDK:-false}" version cversion c up tag reason list
	local -A selected=() reasons=() tags=()
	# The components' version, and the SDK's: package.json's before it.
	cversion="$(release_version "$(git rev-parse HEAD)")"
	case "${GITHUB_REF:-}" in
	refs/tags/v*) version="${GITHUB_REF#refs/tags/v}" selection=none sdk=true release=true ;;
	*)
		version="$(jq -er .version "$root/package.json")-$cversion"
		[ "$sdk$release" != truetrue ] || ! has_tag "v$version" ||
			die "tag v$version exists already: this commit's SDK has been released (or its release broke: re-run that run's failed jobs)"
		;;
	esac
	# semver (npm rejects anything else), as in semver.org's regular expression
	local n='(0|[1-9][0-9]*)' id='(0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)'
	[[ "$version" =~ ^$n\.$n\.$n(-$id(\.$id)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$ ]] || die "$version is not a semver version"
	case "$selection" in
	auto) list='' ;;
	none)
		[ "$sdk" = true ] || die "nothing to do: no component and no SDK"
		list=' '
		;;
	all) list=" ${components[*]} " ;;
	*)
		list=" ${selection//,/ } "
		for c in $list; do
			[[ " ${components[*]} " = *" $c "* ]] || die "no component '$c' (auto, all, none, or a list of: ${components[*]})"
		done
		[ -n "${list// /}" ] || die "no component given (auto, all, none, or a list of: ${components[*]})"
		;;
	esac

	for c in "${components[@]}"; do
		up="${upstream[$c]:-}" reason='' selected[$c]=false
		if [ -z "$list" ]; then
			reason="$(why "$c")"
		elif [[ $list = *" $c "* ]]; then
			reason="asked for"
		fi
		if [ -z "$reason" ] && [ -n "$up" ]; then
			[ "${selected[$up]}" != true ] || reason="consumes $up, which is picked"
		fi
		if [ -z "$reason" ]; then
			[ -n "$list" ] && reason="not asked for" || reason="no change since $(newest_tag "$c")"
		elif [ "$release" = true ] && has_tag "$c-v$cversion"; then
			reason="released already as $c-v$cversion"
		else
			selected[$c]=true
		fi
		reasons[$c]="$reason"
		# What consumes it is built with this commit's release of it, else
		# with the newest.
		tags[$c]="$(newest_tag "$c")"
		if has_tag "$c-v$cversion" || { [ "$release" = true ] && [ "${selected[$c]}" = true ]; }; then
			tags[$c]="$c-v$cversion"
		fi
	done

	selected[sdk]="$sdk" reasons[sdk]="$([ "$sdk" = true ] && echo "asked for" || echo "not asked for")"
	case "${GITHUB_REF:-}" in refs/tags/v*) reasons[sdk]="the tag v$version was pushed" ;; esac

	{
		echo "### Plan: $([ "$release" = true ] && echo release || echo "dry run") of $cversion ($selection)"
		echo
		echo "| Component | Run | Why |"
		echo "| --- | --- | --- |"
		for c in "${components[@]}" sdk; do
			up="${upstream[$c]:-}" reason="${reasons[$c]}"
			if [ -n "$up" ] && [ "${selected[$c]}" = true ]; then
				reason+="; built with ${tags[$up]:-no $up release}"
				[ "$c" != distros ] || reason+=" on ${tags[base]:-no base release}"
			fi
			echo "| $c | $([ "${selected[$c]}" = true ] && echo yes || echo no) | $reason |"
		done
		echo
	} | report

	{
		echo "version=$version"
		echo "component-version=$cversion"
		echo "release=$release"
		for c in "${components[@]}" sdk; do echo "$c=${selected[$c]}"; done
		for c in "${consumed[@]}"; do echo "$c-tag=${tags[$c]}"; done
		echo "reasons=$(for c in "${components[@]}" sdk; do jq -n --arg c "$c" --arg r "${reasons[$c]}" '{($c): $r}'; done | jq -sc add)"
	} >> "${GITHUB_OUTPUT:-/dev/null}"
}

# need JQ: of $NEEDS.
need() { jq -r "$1 // empty" <<< "$NEEDS"; }

summary() {
	local release version cversion c result state tag url repo="${GITHUB_REPOSITORY:-pithings/unkernel}"
	[ -n "${NEEDS:-}" ] || die "no \$NEEDS"
	version="$(need .plan.outputs.version)" release="$(need .plan.outputs.release)"
	cversion="$(need '.plan.outputs["component-version"]')"
	url="${GITHUB_SERVER_URL:-https://github.com}/$repo/releases/tag"
	{
		echo "### $([ "$release" = true ] && echo Release || echo "Dry run") of $cversion"
		echo
		echo "| Component | Result | Why |"
		echo "| --- | --- | --- |"
		for c in "${components[@]}" sdk; do
			result="$(need ".[\"$c\"].result")"
			if [ "$(need ".plan.outputs[\"$c\"]")" != true ]; then
				state="not run"
			else
				case "$result" in
				success)
					state="passed, nothing published"
					if [ "$release" = true ]; then
						tag="$c-v$cversion"
						[ "$c" != sdk ] || tag="v$version"
						state="published [$tag]($url/$tag)"
						# Only this repository publishes the package (sdk-release.yml).
						[ "$c:$repo" != sdk:pithings/unkernel ] || state+=" and [npm](https://www.npmjs.com/package/unkernel/v/$version)"
					fi
					;;
				skipped) state="**not run**: a job before it failed or was cancelled" ;;
				*) state="**$result**" ;;
				esac
			fi
			echo "| $c | $state | $(need ".plan.outputs.reasons | fromjson[\"$c\"]") |"
		done
		echo
		[ "$release" = true ] || echo "A dry run publishes nothing, so kernel, base and distros were built with the releases the plan names, not with this run's kwemu, kernel and graphics."
	} | report
}

case "${1:-}" in
--plan) [ $# -le 2 ] || usage; plan "${2:-auto}" ;;
--summary) [ $# = 1 ] || usage; summary ;;
*) usage ;;
esac

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Steam: Valve's native aarch64 Linux client (the Steam Frame's, which Valve
// does not support on other ARM machines), its windows on the page's Wayland
// desktop through Xwayland and xwayland-satellite (xwl.ts; Debian): the
// client's UI links libX11 and GTK 2 and exits without an X display. Valve's
// launcher (bin_steam.sh) knows only the x86 bootstrap, so steam.sh does its
// job: it puts the packages that Valve's steam_client_linuxarm64 manifest
// names where the client looks for them (~/.local/share/Steam/package, 364 MB),
// from the page's mirror, else Valve's server, checked against the manifest's
// SHA-256, on the first start and for each update; takes the client binary
// (steamrtarm64/steam, which links only glibc) out of one of them, makes the
// ~/.steam links the client asks for, and starts the client again when it
// exits with 42 (it updated itself) or gives up on its first update, whose
// packages it fetches itself where they are missing. Its games are x86, which the
// kernel runs itself (kwemu's x86 front end, kwemu/.agents/x64.md). Steam starts
// them in an x86 container (pressure-vessel) through its FEX tool, whose
// fex-compat-tool has the container run everything in arm64 FEX on an x86
// root file system that is not here, so steam.sh puts a script in place of
// fex-compat-tool that runs the command as it is (FEX_SHIM, below), and adds
// a compatibility tool that does the same (NATIVE_TOOL).
import type { TerminalApp } from "../types.ts";
import { XWL_DOWNLOAD, XWL_PACKAGES, XWL_PREP, XWL_SH } from "../xwl.ts";

const README = `Steam: Valve's native arm64 Linux client, as windows on the page's desktop
(X through Xwayland and xwayland-satellite).
Experimental: Valve supports this client on its own hardware only, and its
games are x86 (below).

The first start downloads the client (about 364 MB, into ~/.local/share/Steam:
have 2 GiB free on the disk) and unpacks it for a few minutes; then it restarts
and shows the sign-in window. Updates are downloaded the same way when Steam
is started here. What is missing Steam downloads itself; when that gives up
part way ("Steam needs to be online to update"), steam.sh starts it again,
which goes on from there.
It is slow: the UI is a Chromium on an emulated CPU.

  ./xwl.sh ./steam.sh            start it (arguments go to the client)
  rm -rf ~/.local/share/Steam    start over from the download

Games are x86, which the kernel here runs itself. Steam starts them through
its FEX tool, which fails here (no x86 root file system), so steam.sh
replaces that tool's fex-compat-tool with a script that runs the game as it
is, as soon as Steam has installed the tool (it comes with the first game).
The first game also installs Debian's x86 graphics libraries (64 and 32-bit,
a 150 MB download, about 640 MB on the disk), which takes a minute or
more. What was run is in /tmp/kw-fex-shim.log. Steam also lists "x86, as is"
under a game's Properties, Compatibility, if it takes custom tools.

For feedback, what to look at and send:
  steam.log                                 the client's output of the last run
  ~/.steam/steam/logs/steamwebhelper.log    the UI's Chromium
  the xwayland-satellite log xwl.sh names when it starts
Ctrl-C in this terminal stops Steam and X.
`;

const STEAM_SH = `#!/bin/sh
# Start Valve's arm64 Steam client on the X display xwl.sh made: fetch its
# packages (the first run, and each update), keep the ~/.steam links it asks
# for, and start it again whenever it exits with 42 (it updated itself).
set -e
[ "$(id -u)" != 0 ] || { echo "Steam does not run as root"; exit 1; }
here=$(pwd)
R=\${XDG_DATA_HOME:-$HOME/.local/share}/Steam
CDN=https://client-update.steamstatic.com
P=$R/package
mkdir -p "$P"
# The client's packages, before Steam looks for them: what Valve's manifest
# names and $P lacks, checked against its SHA-256. Steam takes what is there
# and fetches the rest itself. Not with a beta chosen (another manifest), nor
# when the manifest is the installed one's.
# get BASE [CURL-ARG...]: fetch what is missing of ./packages from BASE.
get() {
	base=$1; shift
	while read -r f h; do
		[ -e "$P/$f" ] || printf 'url = "%s/%s"\\noutput = "%s/%s"\\n' "$base" "$f" "$here/part" "$f"
	done <"$here/packages" >"$here/fetch"
	[ -s "$here/fetch" ] || return 0
	rm -rf "$here/part"; mkdir "$here/part"
	echo "Downloading $(grep -c ^url "$here/fetch") Steam packages from $base"
	curl -fL --parallel --parallel-max 6 "$@" -K "$here/fetch" || true
	while read -r f h; do
		[ -e "$here/part/$f" ] || continue
		echo "$h  $here/part/$f" | sha256sum -c --status - && mv "$here/part/$f" "$P/$f" || echo "$f: incomplete or damaged, dropped"
	done <"$here/packages"
	rm -rf "$here/part" "$here/fetch"
}
if [ ! -s "$P/beta" ] && curl -fsSL --max-time 30 -o "$here/manifest" "$CDN/steam_client_linuxarm64" &&
	! { [ -e "$P/steam_client_linuxarm64.installed" ] && cmp -s "$here/manifest" "$P/steam_client_linuxarm64.manifest"; }; then
	# Each package's compressed file (zipvz) where it has one, as Steam does.
	awk -F'"' '
		$2 == "file" || $2 == "zipvz" { f = $4 }
		$2 == "sha2" || $2 == "sha2vz" { h = $4 }
		/}/ { if (f != "" && h != "") print f, h; f = h = "" }' "$here/manifest" >"$here/packages"
	# The page's mirror, where the page routes its name (the browser fetches
	# it then, not the guest's network); what it lacks, from Valve.
	case $(getent hosts mirror.unkernel.dev 2>/dev/null) in
	198.51.100.*) get http://mirror.unkernel.dev/steam ;;
	esac
	get "$CDN" --retry 3
fi
if [ ! -x "$R/steamrtarm64/steam" ]; then
	f=$(awk '/^bins_linuxarm64_linuxarm64[.]/ { print $1 }' "$here/packages" 2>/dev/null || true)
	[ -n "$f" ] && [ -e "$P/$f" ] || { echo "Steam's client did not download: run this again"; exit 1; }
	echo "Unpacking the client"
	case $f in
	*.vz.*)
		# Valve's VZ: "VZa", 4 bytes, LZMA's 5 property bytes, the LZMA data,
		# then a CRC, the size (4 bytes) and "zv". As an .lzma file: the
		# properties, the size in 8 bytes, the data.
		{ tail -c +8 "$P/$f" | head -c 5; tail -c 6 "$P/$f" | head -c 4; head -c 4 /dev/zero; tail -c +13 "$P/$f" | head -c -10; } 2>/dev/null |
			xz -dc --format=lzma >"$here/client.zip" ;;
	*) cp "$P/$f" "$here/client.zip" ;;
	esac
	unzip -o -q "$here/client.zip" steamrtarm64/steam -d "$R"
	chmod 755 "$R/steamrtarm64" "$R/steamrtarm64/steam"
	rm -f "$here/client.zip"
fi
mkdir -p "$HOME/.steam"
ln -sfn "$R" "$HOME/.steam/steam"
ln -sfn "$R" "$HOME/.steam/root"
ln -sfn "$R/linuxarm64" "$HOME/.steam/sdkarm64"
# What games are started with: the overlay is preloaded from bin32, bin64 and
# bin64/../steamrtarm64 (the client's x86 files are in ubuntu12_32 and
# ubuntu12_64, as on x86, where Valve's steam.sh makes these links).
ln -sfn "$R/ubuntu12_32" "$HOME/.steam/bin32"
ln -sfn "$R/ubuntu12_64" "$HOME/.steam/bin64"
ln -sfn "$R/linux32" "$HOME/.steam/sdk32"
ln -sfn "$R/linux64" "$HOME/.steam/sdk64"
# The compatibility tool that runs a game as it is (README), where the
# client looks for such tools; the one an earlier steam.sh put there goes.
rm -rf "$R/compatibilitytools.d/box64"
mkdir -p "$R/compatibilitytools.d/kw-native"
cp -p "$here"/kw-native/* "$R/compatibilitytools.d/kw-native/"
# Games run as they are: Steam's FEX tool (it comes with the first game)
# starts them with fex-compat-tool VERB -- COMMAND...; put ./fex-shim there,
# which runs the command itself. Looked at for as long as this script runs:
# Steam installs the tool, and updates it, while it runs.
fex=$R/steamapps/common/FEX-Emu/fex-compat-tool
native_fex() {
	[ -f "$fex" ] && ! cmp -s "$here/fex-shim" "$fex" || return 0
	grep -q kw-fex-shim "$fex" || cp -p "$fex" "$fex.real"
	cp "$here/fex-shim" "$fex.new" && chmod 755 "$fex.new" && mv "$fex.new" "$fex" &&
		echo "Steam's FEX tool now runs games as they are ($fex; the original is fex-compat-tool.real)"
}
native_fex
while sleep 1 && kill -0 $$ 2>/dev/null; do native_fex || true; done &
# The client cannot read a CPU frequency here and says so on every start.
export CPU_MHZ=\${CPU_MHZ:-2000}
# steamwebhelper.sh pins the UI to CPUs 2 to 6 (taskset 0x7c), which fails on
# a machine with fewer than three: ./bin/taskset drops the mask then.
taskset 0x7c true 2>/dev/null || { echo "fewer than 3 CPUs: running the UI unpinned (./bin/taskset)"; PATH=$here/bin:$PATH; export PATH; }
echo "$(nproc) CPUs, $(awk '/MemTotal/ { printf "%d MiB RAM", $2 / 1024 }' /proc/meminfo), $(df -h --output=avail "$R" | tail -n 1 | tr -d ' ') free in $R"
log=$here/steam.log
: >"$log"
tries=0
cd "$R"
while :; do
	{ st=0; "$R/steamrtarm64/steam" "$@" || st=$?; echo $st >"$here/.status"; } 2>&1 | tee -a "$log"
	st=$(cat "$here/.status")
	if [ "$st" = 42 ]; then
		echo "Steam updated itself: starting it again" | tee -a "$log"
	elif [ "$st" != 0 ] && [ ! -e "$R/package/steam_client_linuxarm64.installed" ] && [ $tries -lt 8 ]; then
		# The client gives up on its first update when downloads fail
		# ("Repeatedly failed to download packages"); what it has is kept, so
		# another start goes on from there.
		tries=$((tries + 1))
		echo "Steam ended (status $st) before its first update was done: starting it again ($tries of 8)" | tee -a "$log"
		sleep 3
	else
		break
	fi
done
echo "Steam ended with status $st (the output is in $log)"
exit "$st"
`;

// A Steam Play compatibility tool (compatibilitytools.d) that runs a game's
// command as it is, so that the kernel runs its x86 binary (kwemu/.agents/x64.md)
// instead of the FEX tool Steam installs, which wants the Steam Frame's x86
// root file system (/usr/share/guestos/fex-mesa).
const NATIVE_TOOL = `"compatibilitytools"
{
	"compat_tools"
	{
		"kw-native"
		{
			"install_path" "."
			"display_name" "x86, as is"
			"from_oslist" "linux"
			"to_oslist" "linux"
		}
	}
}
`;

const NATIVE_MANIFEST = `"manifest"
{
	"version" "2"
	"commandline" "/run %verb%"
}
`;

const NATIVE_RUN = `#!/bin/sh
# run VERB COMMAND...: Steam's verb (run, waitforexitandrun), then the game's
# command, which runs as it is: the kernel runs an x86 binary itself.
shift
exec "$@"
`;

/** What the container takes from the system for a game's graphics, for each x86 architecture. */
const X86_LIBS = [
	"libc6", "libgcc-s1", "libstdc++6", "libcrypt1", "libudev1", "libx11-6", "libxcb1", "libxcb-dri3-0", "libxinerama1",
	"libgl1", "libegl1", "libgbm1", "libgl1-mesa-dri",
].flatMap((p) => [`${p}:amd64`, `${p}:i386`]);

// What steam.sh puts in place of the FEX tool's fex-compat-tool
// (steamapps/common/FEX-Emu, kept beside it as fex-compat-tool.real): Steam
// starts every x86 game through it, whichever compatibility tool the game
// has. The original names FEX to the game's container
// (STEAM_COMPAT_EMULATOR), which then starts arm64 programs (FEXCompatTool)
// that an x86 container cannot load; without it the container is plain x86.
const FEX_SHIM = `#!/bin/sh
# fex-compat-tool VERB -- COMMAND...: in place of Steam's (.real, beside
# this), run the command as it is: the kernel runs an x86 binary itself.
log=/tmp/kw-fex-shim.log
echo "$(date +%T) $*" >>$log
case $1 in run|waitforexitandrun) shift ;; esac
[ "$1" != -- ] || shift
# The arm64 overlay, which no x86 program can load.
unset LD_PRELOAD
# The container takes its GL and libc from the system: once, Debian's x86 ones.
libs="${X86_LIBS.join(" ")}"
if [ "$(dpkg-query -W -f '\${db:Status-Status}\\n' $libs 2>/dev/null | grep -cx installed)" != ${X86_LIBS.length} ]; then
	echo "Installing the x86 graphics libraries (once)" | tee -a $log
	{
		sudo -n dpkg --add-architecture amd64 && sudo -n dpkg --add-architecture i386 &&
			sudo -n apt-get update -q &&
			sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends -o DPkg::Lock::Timeout=600 $libs
	} </dev/null >>$log 2>&1 || echo "The x86 graphics libraries did not install (see $log)" >&2
fi
exec "$@"
`;

const TASKSET = `#!/bin/sh
# taskset MASK COMMAND...: run COMMAND without pinning it (steam.sh puts this
# first in PATH where the machine lacks the CPUs Steam's mask names).
shift
exec "$@"
`;

export default {
	id: "steam",
	title: "Steam",
	desc: "Valve's native arm64 Steam client (experimental, unsupported by Valve), as windows on the page through Xwayland",
	// Rising steam, three wisps (crafted).
	icon: { svg: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 20c-2-2.5 2-4 0-6.5s2-4 0-6.5"/><path d="M12 21c-2-2.5 2-4.5 0-7s2-4.5 0-7 1-3 0-4"/><path d="M17 20c-2-2.5 2-4 0-6.5s2-4 0-6.5"/></g>' },
	colors: ["#1b2838", "#0b1220"],
	needs: { wayland: true, net: true },
	// The libraries are what the client's aarch64 binaries name as NEEDED and
	// do not bring themselves (steamui.so, steamclient.so, the web helper and
	// its libcef.so; read from Valve's packages on 2026-11-25), less what the
	// image has; apt installs no recommended packages here, so each is named.
	packages: {
		debian: [
			...XWL_PACKAGES, "curl", "unzip", "lsof", "xdg-user-dirs", "fonts-dejavu",
			"libgtk2.0-0t64", "libgdk-pixbuf-2.0-0", "libglib2.0-0t64", "libpango-1.0-0", "libcairo2", "libfreetype6",
			"libatk1.0-0t64", "libatk-bridge2.0-0t64", "libatspi2.0-0t64", "libibus-1.0-5", "libcups2t64", "libnm0", "libnss3", "libnspr4",
			"libx11-6", "libx11-xcb1", "libxcb1", "libxext6", "libxi6", "libxtst6", "libxfixes3", "libxrandr2", "libxrender1", "libxinerama1",
			"libxcomposite1", "libxdamage1", "libxkbcommon0", "libice6", "libsm6",
			"libgl1", "libegl1", "libgbm1", "libdrm2", "libvulkan1", "mesa-vulkan-drivers", "libva2", "libvdpau1",
			"libpipewire-0.3-0t64", "libpulse0", "libasound2t64", "libopenal1", "libsdl2-2.0-0", "libsndfile1", "libasyncns0",
		],
	},
	downloads: [XWL_DOWNLOAD],
	files: {
		README,
		"xwl.sh": { content: XWL_SH, mode: 0o755 },
		"steam.sh": { content: STEAM_SH, mode: 0o755 },
		"bin/taskset": { content: TASKSET, mode: 0o755 },
		"fex-shim": { content: FEX_SHIM, mode: 0o755 },
		"kw-native/compatibilitytool.vdf": NATIVE_TOOL,
		"kw-native/toolmanifest.vdf": NATIVE_MANIFEST,
		"kw-native/run": { content: NATIVE_RUN, mode: 0o755 },
	},
	commands: [
		"cat README",
		XWL_PREP,
		"./xwl.sh ./steam.sh",
	],
} satisfies TerminalApp;

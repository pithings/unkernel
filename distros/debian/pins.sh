# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the Debian image (build.sh), sourced. The root file
# system of the official debian:trixie-slim arm64 image, as debuerreotype
# publishes it (a minbase debootstrap without docs, man pages and locales).
# Pinned to a commit of the dist-arm64v8 branch, whose files do not change;
# DEBIAN_EPOCH is that build's snapshot.debian.org date
# (rootfs.debuerreotype-epoch). DEBIAN_TARBALL=file overrides the download.
DEBIAN_VERSION=13.8
DEBIAN_EPOCH=20261218
DEBIAN_ARTIFACTS_COMMIT=c6456e3451089a15330de6fa33c75d47fa1ef247
DEBIAN_TARBALL_NAME="debian-trixie-slim-$DEBIAN_EPOCH-arm64.tar.gz"
DEBIAN_URL="https://raw.githubusercontent.com/debuerreotype/docker-debian-artifacts/$DEBIAN_ARTIFACTS_COMMIT/trixie/slim/oci/blobs/rootfs.tar.gz"
DEBIAN_SHA256=9ecb652be573c707bd41b8b97f2597c2edd52a5ca421b966f5c8fc8a118ba6ed
# The package lists baked into the image (build.sh): main for arm64 of the
# image's three suites, as snapshot.debian.org has them at DEBIAN_EPOCH (the
# snapshot URLs in the image's debian.sources). One line per file: archive,
# suite, path under dists/SUITE/, SHA-256, and the mtime apt gives its copy,
# which is the server's Last-Modified: deb.debian.org's where it still
# served the same file when pinned (snapshot.debian.org's is its own import
# time), else the Date of the suite's InRelease (no later than the real one,
# so apt's If-Modified-Since never hides a newer file). Only the mtime of
# InRelease matters to a later apt-get update (Hit without a download when
# exact).
DEBIAN_LISTS_SNAPSHOT="${DEBIAN_EPOCH}T000000Z"
DEBIAN_LISTS="
debian          trixie          InRelease                    bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870 1795252774
debian          trixie          main/binary-arm64/Packages.xz 5b9a010e6730e4019e90fcb81c92ad59f061955890d691b7d111637d3f8d3dab 1795250491
debian          trixie-updates  InRelease                    4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d 1797538497
debian          trixie-updates  main/binary-arm64/Packages.xz eea860c5dea11680e64299adb2736c2367c4235763a66f2b70ca61ce1b51978a 1793887066
debian-security trixie-security InRelease                    1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f 1797544424
debian-security trixie-security main/binary-arm64/Packages.xz 6b3378e14f52c7561f36681ea45ff603de81fbb537cfba8b5ae153c4401ce6e5 1797544424
"
# The Contents files the command -> package map (/usr/lib/kw-commands) is
# made from, of trixie main at the same snapshot: path under dists/trixie/
# and SHA-256. Contents-arm64 has no arch:all packages; Contents-all has
# them. The other two suites' are empty.
DEBIAN_CONTENTS="
main/Contents-arm64.gz 2815863112604e36e8a4a4903cd5c7012e0a2ee99ce5e894c8fdbaa0fb5053f5
main/Contents-all.gz   6e22294506feb918d3cd53c3296512911c2fb7ce6bb695d8ee6020a452b39094
"
# wland's relay (https://github.com/pithings/wland, MPL-2.0 AND MIT): the
# static aarch64 wlandr of a wland release, installed as /usr/lib/kw/wlandr
# (the kw layer's /usr/lib/kw/bin/wland starts it; Wayland apps as windows
# in the page). Only this image has it: the base and Alpine have no relay.
# The asset is the --link-only build (wlandr-link-linux-arm64.tar.gz, entry
# wlandr; no HTTP server). GL apps by GPU resource (--dmabuf virtgpu, which
# bin/wland passes only to a relay that has it) need 0.1.0-261122 or later,
# as does the page (web/package.json; .agents/web.md, Wayland desktop).
# The relay at boot (wland --boot: --link-on-demand, read from wlandr
# --version, as --no-fence-wait is) needs 0.1.0-261122-632f589 or later;
# with an older one the boot starts none and wland CMD works as before.
# Bump together: WLANDR_VERSION, WLANDR_SHA256 and wland's version in
# web/package.json. build.sh takes a local relay from KW_WLANDR instead
# (development).
WLANDR_VERSION=v0.1.0-261208-e72f4c9
WLANDR_TARBALL="wlandr-link-$WLANDR_VERSION-linux-arm64.tar.gz"
WLANDR_URL="https://github.com/pithings/wland/releases/download/$WLANDR_VERSION/wlandr-link-linux-arm64.tar.gz"
WLANDR_SHA256=eacd7d46be71dc0631159e0c95a999e6e480c795a42dacad14503b24dccf6916
# xwayland-satellite (https://github.com/Supreeeme/xwayland-satellite,
# MPL-2.0): rootless Xwayland for wland, X apps' windows as Wayland windows,
# installed as /usr/lib/kw/xwayland-satellite, which wland's relay starts
# when an X client connects (bin/wland, where the relay has lodpi: wland
# 0.1.0-261125-0023837 or later). Neither
# Debian nor upstream ships a binary: this is Fedora 43's aarch64 build,
# whose newest glibc symbol is 2.34 (Arch Linux ARM's needs 2.43, trixie has
# 2.41), from Koji, which keeps every build. This is the build's unsigned
# RPM: Koji prunes its signed copies (data/signed/...) and the updates
# mirror keeps only a release's newest build; the signed RPM differs only
# in its header, its xwayland-satellite is the same file. It
# needs libxcb-cursor0 and libfontconfig1 (DEBIAN_PACKAGES in build.sh)
# and, at run time, Xwayland (Debian's xwayland, not in the image: 215 MiB
# installed with Mesa).
XWS_VERSION=0.8.3-1.fc43
XWS_RPM="xwayland-satellite-$XWS_VERSION.aarch64.rpm"
XWS_URL="https://kojipkgs.fedoraproject.org/packages/xwayland-satellite/0.8.3/1.fc43/aarch64/$XWS_RPM"
XWS_SHA256=0ddf1e8d5071d54d3edc407a5d9f855a784625c46b6ba7a74f8062f8ac7cf0ea

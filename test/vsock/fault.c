// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Guest side of test/vsock.test.ts: data between an AF_VSOCK connection to
// the host and a mapping of a file, whose pages come from the file system
// while the kernel copies them under the socket's lock. Static aarch64 musl,
// built by the test:
//
//   zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 -s -o fault test/vsock/fault.c
//
//   fault send FILE PORT     the file, from its mapping
//   fault recv FILE PORT     as many bytes as the file has, over a private mapping of it
//
// Prints "sent N" or "received N", with a wrong byte's offset if one is not 0x5a.
#include <fcntl.h>
#include <linux/vm_sockets.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>

int main(int argc, char **argv)
{
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST };
	struct stat st;
	size_t at = 0;
	ssize_t n;
	char *m;
	int f, s, receive;

	if (argc != 4)
		return 2;
	receive = !strcmp(argv[1], "recv");
	a.svm_port = atoi(argv[3]);
	f = open(argv[2], O_RDONLY);
	if (f < 0 || fstat(f, &st) < 0)
		return perror(argv[2]), 1;
	m = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, f, 0);
	if (m == MAP_FAILED)
		return perror("mmap"), 1;
	madvise(m, st.st_size, MADV_RANDOM); /* no readahead: a fault for every page */
	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0 || connect(s, (struct sockaddr *)&a, sizeof(a)) < 0)
		return perror("connect"), 1;
	while (at < (size_t)st.st_size) {
		n = receive ? recv(s, m + at, st.st_size - at, 0) : send(s, m + at, st.st_size - at, 0);
		if (n <= 0)
			return perror(argv[1]), 1;
		at += n;
	}
	printf("%s %zu\n", receive ? "received" : "sent", at);
	for (at = 0; at < (size_t)st.st_size; at++)
		if (m[at] != 0x5a)
			return printf("wrong at %zu\n", at), 1;
	return 0;
}

// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A CPU whose code caches cannot get their reserve asks for it ever more
// rarely (arch/wasm/mm/tlb.c, "Lending the reserve"). Fills the guest's
// memory, holds every 64th page in pipes (vmsplice: they cannot move, and
// some lie in the reserve), frees the rest and keeps a CPU compiling more
// code than its caches hold for 30 s, in which a take may fail 6 times (at
// 0, 1, 3, 7, 15 and 31 s). Exits 0 if so, 2 if it could not tell. As root, on one CPU:
//   zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 -o DIR/cache-retry test/cache-retry.c
//   node js/cli.ts --no-net --mem 512 --user root --mount DIR:/mnt/t:ro --run /mnt/t/cache-retry
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/sysinfo.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#define PAGE 4096
#define SECONDS 30
#define MAX_FAILED 6
#define FUNCS 5000 /* of WORDS instructions: twice the ring of compiled code */
#define WORDS 64

static void die(const char *what)
{
	perror(what);
	exit(2);
}

static double now(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec + t.tv_nsec / 1e9;
}

static long vmstat(const char *name)
{
	char key[64];
	long value, found = -1;
	FILE *f = fopen("/proc/vmstat", "r");

	if (!f)
		die("/proc/vmstat");
	while (fscanf(f, "%63s %ld", key, &value) == 2)
		if (!strcmp(key, name))
			found = value;
	fclose(f);
	return found;
}

static void pin_pages(void)
{
	struct sysinfo si;
	size_t pages;
	char *mem;
	int fd[2], room = 0;

	sysinfo(&si);
	pages = si.freeram / PAGE - 3000;
	mem = mmap(NULL, pages * PAGE, PROT_READ | PROT_WRITE,
		   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (mem == MAP_FAILED)
		die("mmap");
	madvise(mem, pages * PAGE, MADV_NOHUGEPAGE);
	for (size_t i = 0; i < pages; i++)
		mem[i * PAGE] = 1;
	for (size_t i = 0; i < pages; i += 64, room--) {
		struct iovec v = { mem + i * PAGE, PAGE };

		if (!room) {
			if (pipe(fd))
				die("pipe");
			room = fcntl(fd[1], F_SETPIPE_SZ, 1 << 20) / PAGE;
			if (room <= 0)
				die("F_SETPIPE_SZ");
		}
		if (vmsplice(fd[1], &v, 1, SPLICE_F_NONBLOCK) != PAGE)
			die("vmsplice");
	}
	munmap(mem, pages * PAGE);
}

int main(void)
{
	uint32_t *code;
	double start;
	long before, failed, taken;

	pin_pages();
	code = mmap(NULL, FUNCS * WORDS * 4, PROT_READ | PROT_WRITE | PROT_EXEC,
		    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (code == MAP_FAILED)
		die("mmap");
	for (int f = 0; f < FUNCS; f++) {
		uint32_t *w = code + f * WORDS;
		int i = 1;

		w[0] = 0xd2800001 | 3000 << 5; /* mov x1, #3000 */
		for (; i < WORDS - 3; i++) /* add xA, xB, #1 (x2 to x9) */
			w[i] = 0x91000400 | (((f + i) & 7) + 2) << 5 | (((f * 3 + i) & 7) + 2);
		w[i++] = 0xf1000421; /* subs x1, x1, #1 */
		w[i] = 0x54000001 | ((1 - i) & 0x7ffff) << 5; /* b.ne the first add */
		w[i + 1] = 0xd65f03c0; /* ret */
	}
	__builtin___clear_cache((char *)code, (char *)(code + FUNCS * WORDS));

	before = vmstat("cma_alloc_fail");
	taken = vmstat("cma_alloc_success");
	if (before < 0) {
		fprintf(stderr, "no cma_alloc_fail in /proc/vmstat\n");
		return 2;
	}
	for (start = now(); now() - start < SECONDS;)
		for (int f = 0; f < FUNCS; f++)
			((void (*)(void))(code + f * WORDS))();
	failed = vmstat("cma_alloc_fail") - before;
	taken = vmstat("cma_alloc_success") - taken;
	printf("%ld takes failed and %ld succeeded in %d s\n", failed, taken, SECONDS);
	if (taken || failed < 2) {
		printf("SKIP: the reserve could be taken, or was not asked for\n");
		return 2;
	}
	printf("%s\n", failed <= MAX_FAILED ? "PASS" : "FAIL: no back-off");
	return failed > MAX_FAILED;
}

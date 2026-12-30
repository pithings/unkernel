// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Marcel
// kwvk readback test: every fence wait sees its own submit's GPU results, never a neighbouring submit's, and no
// readback reverts a CPU write (graphics/kwvk/PROTOCOL.md, Amendments, "Readback at submit").
//
// One host-visible coherent memory holds SLOTS buffers of 512 bytes. Submit i uses slot i % SLOTS: the CPU writes
// words 0..63 with i * 64 + j, a command buffer runs 1..3 dispatches of double.comp on them (the count differs per
// slot), so after the fence the words must be (i * 64 + j) << d. Words 64..127 of every slot (inside the bound
// range, so marked and read back, but never written by the GPU) get CPU writes at random times, also while the
// slot's submit is in flight, and must always read as the CPU's last value.
// First, probes() runs two fixed orders that the random phase reaches only rarely. Then up to SLOTS submits are in
// flight; waits are random: right after the submit, deferred, all pending fences at once, a timeout-0 poll first,
// or two threads waiting on the same fence. A second lane (thread) runs the same loop on its own memory through the
// same queue (vkQueueSubmit under a mutex); each lane now and then flushes either memory (vkFlushMappedMemoryRanges). A VK_TIMEOUT from a wait without timeout also fails it.
//
//   vk-readback-stress [ITERATIONS] [SEED]
#include "vk-common.h"
#include "double_comp.h"
#include <pthread.h>
#include <unistd.h>
#define SLOTS 4
#define WORDS 128 /* per slot: 0..63 GPU-doubled, 64..127 CPU-only */
#define GPU_WORDS 64

static pthread_mutex_t queue_mu = PTHREAD_MUTEX_INITIALIZER;
static int iterations;

struct lane {
	const char *name;
	struct ctx *c;
	VkDeviceMemory mem;
	VkDeviceMemory other; /* the other lane's memory, flushed at random too */
	volatile uint32_t *p; /* the whole mapping */
	VkBuffer buf[SLOTS];
	VkCommandBuffer cb[SLOTS];
	VkCommandBuffer cb0_again; /* slot 0's work once more (the probes submit it while cb[0] is pending) */
	VkFence fence[SLOTS];
	int dispatches[SLOTS];
	int64_t seq[SLOTS]; /* the submit a slot holds */
	int pending[SLOTS]; /* submitted, not yet checked */
	uint32_t cpu_last[SLOTS][WORDS - GPU_WORDS];
	unsigned rng;
	long bad, checks, two_waiter, multi, polled, immediate;
	long spurious; /* VK_TIMEOUT from a wait without timeout (counted, then waited again) */
};

static pthread_mutex_t spurious_mu = PTHREAD_MUTEX_INITIALIZER;

/* vkWaitForFences without timeout; a VK_TIMEOUT is wrong there: counted, and the wait repeated */
static void wait_forever(struct lane *l, uint32_t n, const VkFence *fs)
{
	VkResult r;
	while ((r = vkWaitForFences(l->c->dev, n, fs, VK_TRUE, UINT64_MAX)) == VK_TIMEOUT) {
		pthread_mutex_lock(&spurious_mu);
		l->spurious++;
		pthread_mutex_unlock(&spurious_mu);
	}
	if (r != VK_SUCCESS) {
		fprintf(stderr, "%s: vkWaitForFences: %d\n", l->name, r);
		exit(1);
	}
}

static unsigned rnd(struct lane *l) { return l->rng = l->rng * 1103515245u + 12345u, l->rng >> 8; }

static void lane_init(struct lane *l, struct ctx *c, const char *name, unsigned seed, VkPipeline pipe, VkPipelineLayout pl,
		      VkDescriptorSetLayout dsl)
{
	memset(l, 0, sizeof *l);
	l->name = name, l->c = c, l->rng = seed;
	VkDeviceSize slot = WORDS * 4, size = slot * SLOTS;
	VkBufferCreateInfo bci = {.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = slot, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT};
	for (int k = 0; k < SLOTS; k++)
		CHECK(vkCreateBuffer(c->dev, &bci, NULL, &l->buf[k]));
	VkMemoryRequirements req;
	vkGetBufferMemoryRequirements(c->dev, l->buf[0], &req);
	if (slot % req.alignment) {
		fprintf(stderr, "%s: slot size %llu not a multiple of the alignment %llu\n", name, (unsigned long long)slot, (unsigned long long)req.alignment);
		exit(2);
	}
	VkMemoryAllocateInfo ai = {.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = size,
		.memoryTypeIndex = mem_type(c, req.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT)};
	CHECK(vkAllocateMemory(c->dev, &ai, NULL, &l->mem));
	for (int k = 0; k < SLOTS; k++)
		CHECK(vkBindBufferMemory(c->dev, l->buf[k], l->mem, k * slot));
	CHECK(vkMapMemory(c->dev, l->mem, 0, VK_WHOLE_SIZE, 0, (void **)&l->p));
	for (VkDeviceSize i = 0; i < size / 4; i++)
		l->p[i] = 0; /* what cpu_last starts as */
	VkDescriptorPoolSize ps = {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, SLOTS};
	VkDescriptorPoolCreateInfo dpci = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = SLOTS, .poolSizeCount = 1, .pPoolSizes = &ps};
	VkDescriptorPool dp;
	CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
	VkCommandPoolCreateInfo cpci = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = 0};
	VkCommandPool pool;
	CHECK(vkCreateCommandPool(c->dev, &cpci, NULL, &pool));
	VkCommandBufferAllocateInfo cbai = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = pool, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = SLOTS};
	CHECK(vkAllocateCommandBuffers(c->dev, &cbai, l->cb));
	cbai.commandBufferCount = 1;
	CHECK(vkAllocateCommandBuffers(c->dev, &cbai, &l->cb0_again));
	VkMemoryBarrier mb = {.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT};
	for (int k = 0; k < SLOTS; k++) {
		VkDescriptorSetAllocateInfo dsai = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl};
		VkDescriptorSet ds;
		CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));
		VkDescriptorBufferInfo bi = {l->buf[k], 0, VK_WHOLE_SIZE};
		VkWriteDescriptorSet w = {.sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi};
		vkUpdateDescriptorSets(c->dev, 1, &w, 0, NULL);
		l->dispatches[k] = 1 + k % 3;
		for (int again = 0; again <= (k == 0); again++) {
			VkCommandBuffer cb = again ? l->cb0_again : l->cb[k];
			VkCommandBufferBeginInfo bgi = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
			CHECK(vkBeginCommandBuffer(cb, &bgi));
			if (again) /* it reads what cb[0], submitted before it, wrote */
				vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 1, &mb, 0, NULL, 0, NULL);
			vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
			vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, NULL);
			for (int d = 0; d < l->dispatches[k]; d++) {
				if (d)
					vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 1, &mb, 0, NULL, 0, NULL);
				vkCmdDispatch(cb, 1, 1, 1); /* 64 invocations: words 0..63 only */
			}
			VkMemoryBarrier hb = {.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER, .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT, .dstAccessMask = VK_ACCESS_HOST_READ_BIT};
			vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &hb, 0, NULL, 0, NULL);
			CHECK(vkEndCommandBuffer(cb));
		}
		VkFenceCreateInfo fci = {.sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
		CHECK(vkCreateFence(c->dev, &fci, NULL, &l->fence[k]));
	}
}

static volatile uint32_t *slot_words(struct lane *l, int k) { return l->p + (size_t)k * WORDS; }

static void cpu_poke(struct lane *l)
{
	int k = rnd(l) % SLOTS, w = rnd(l) % (WORDS - GPU_WORDS);
	uint32_t v = rnd(l) | 1;
	slot_words(l, k)[GPU_WORDS + w] = v;
	l->cpu_last[k][w] = v;
	/* a flush of either memory now and then: it sends the word while the other thread may be reading the same
	 * buffer back, or while the other lane is writing */
	if (l->other && rnd(l) % 4 == 0) {
		VkMappedMemoryRange mr = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = rnd(l) % 2 ? l->mem : l->other, .offset = 0, .size = VK_WHOLE_SIZE};
		CHECK(vkFlushMappedMemoryRanges(l->c->dev, 1, &mr));
	}
}

static void check_slot_shift(struct lane *l, int k, int shift)
{
	volatile uint32_t *s = slot_words(l, k);
	int64_t i = l->seq[k];
	for (int j = 0; j < GPU_WORDS; j++) {
		uint32_t got = s[j], want = (uint32_t)(i * GPU_WORDS + j) << shift;
		l->checks++;
		if (got != want && l->bad++ < 10) {
			long long from = -1; /* the submit whose value it looks like, by the slot's dispatch count */
			if ((got >> shift) % GPU_WORDS == (uint32_t)j)
				from = (got >> shift) / GPU_WORDS;
			fprintf(stderr, "%s: submit %lld slot %d word %d reads %u, want %u (submit %lld's value?)\n", l->name, (long long)i, k, j, got, want, from);
		}
	}
	for (int w = 0; w < WORDS - GPU_WORDS; w++) {
		l->checks++;
		if (s[GPU_WORDS + w] != l->cpu_last[k][w] && l->bad++ < 10)
			fprintf(stderr, "%s: after submit %lld slot %d CPU word %d reads %u, last written %u (reverted)\n", l->name, (long long)i, k, w,
				s[GPU_WORDS + w], l->cpu_last[k][w]);
	}
	l->pending[k] = 0;
}

static void check_slot(struct lane *l, int k) { check_slot_shift(l, k, l->dispatches[k]); }

struct wait_arg {
	struct lane *l;
	VkFence f;
};
static void *second_waiter(void *p)
{
	struct wait_arg *a = p;
	wait_forever(a->l, 1, &a->f);
	return NULL;
}

static void wait_slot(struct lane *l, int k)
{
	if (!l->pending[k])
		return;
	unsigned how = rnd(l) % 8;
	if (how == 0) { /* two threads on one fence */
		struct wait_arg a = {l, l->fence[k]};
		pthread_t t;
		int e = pthread_create(&t, NULL, second_waiter, &a);
		if (e) {
			fprintf(stderr, "%s: pthread_create: %s\n", l->name, strerror(e));
			exit(1);
		}
		wait_forever(l, 1, &l->fence[k]);
		pthread_join(t, NULL);
		l->two_waiter++;
	} else if (how == 1) { /* a timeout-0 poll first */
		VkResult r = vkWaitForFences(l->c->dev, 1, &l->fence[k], VK_TRUE, 0);
		if (r != VK_SUCCESS && r != VK_TIMEOUT) {
			fprintf(stderr, "%s: poll: %d\n", l->name, r);
			exit(1);
		}
		l->polled++;
		wait_forever(l, 1, &l->fence[k]);
	} else if (how == 2) { /* every pending fence at once */
		VkFence fs[SLOTS];
		int idx[SLOTS], n = 0;
		for (int q = 0; q < SLOTS; q++)
			if (l->pending[q])
				idx[n] = q, fs[n++] = l->fence[q];
		wait_forever(l, n, fs);
		for (int q = 0; q < n; q++)
			if (idx[q] != k)
				check_slot(l, idx[q]);
		l->multi++;
	} else {
		wait_forever(l, 1, &l->fence[k]);
	}
	check_slot(l, k);
}

static void lane_run(struct lane *l)
{
	for (int64_t i = 0; i < iterations; i++) {
		int k = (int)(i % SLOTS);
		wait_slot(l, k);
		CHECK(vkResetFences(l->c->dev, 1, &l->fence[k]));
		volatile uint32_t *s = slot_words(l, k);
		for (int j = 0; j < GPU_WORDS; j++)
			s[j] = (uint32_t)(i * GPU_WORDS + j);
		if (rnd(l) % 2)
			cpu_poke(l);
		l->seq[k] = i;
		VkSubmitInfo si = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &l->cb[k]};
		pthread_mutex_lock(&queue_mu);
		CHECK(vkQueueSubmit(l->c->queue, 1, &si, l->fence[k]));
		pthread_mutex_unlock(&queue_mu);
		l->pending[k] = 1;
		for (unsigned n = rnd(l) % 3; n; n--) {
			if (rnd(l) % 2)
				usleep(rnd(l) % 200); /* into the other lane's readback */
			cpu_poke(l); /* CPU writes while the submit is in flight, possibly into its own slot's CPU words */
		}
		if (rnd(l) % 3 == 0) {
			wait_slot(l, k); /* right away: the fence's submit reply carries the readback */
			l->immediate++;
		} else if (rnd(l) % 4 == 0)
			wait_slot(l, (int)(rnd(l) % SLOTS));
	}
	for (int k = 0; k < SLOTS; k++)
		wait_slot(l, k);
}

static void submit(struct lane *l, VkCommandBuffer cb, VkFence f)
{
	VkSubmitInfo si = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb};
	CHECK(vkResetFences(l->c->dev, 1, &f));
	CHECK(vkQueueSubmit(l->c->queue, 1, &si, f));
}

static void fill_slot(struct lane *l, int k, int64_t seq)
{
	volatile uint32_t *s = slot_words(l, k);
	for (int j = 0; j < GPU_WORDS; j++)
		s[j] = (uint32_t)(seq * GPU_WORDS + j);
	l->seq[k] = seq;
}

/*
 * Two orders, single-threaded with nothing else in flight, so the first submit's reply is the one that carries a
 * readback: (1) a CPU write into slot 0 after its submit, either not sent (the reply is merged around it) or
 * sent and followed by another submit before slot 0's wait (the reply is skipped); (2) slot 0's work submitted
 * twice, the second wait first (its read is newer than the first submit's reply, which must not overwrite it).
 */
static void probes(struct lane *l, int rounds)
{
	for (int r = 0; r < rounds; r++) {
		int64_t s0 = 100000 + 2 * r, s1 = s0 + 1;
		fill_slot(l, 0, s0);
		submit(l, l->cb[0], l->fence[0]);
		int w = (int)(rnd(l) % (WORDS - GPU_WORDS));
		uint32_t v = rnd(l) | 1;
		slot_words(l, 0)[GPU_WORDS + w] = v;
		l->cpu_last[0][w] = v;
		if (r % 2) { /* the CPU write sent, and another submit (its flush sends that memory too) before the wait */
			VkMappedMemoryRange mr = {.sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = l->mem, .offset = 0, .size = VK_WHOLE_SIZE};
			CHECK(vkFlushMappedMemoryRanges(l->c->dev, 1, &mr));
			fill_slot(l, 1, s1);
			submit(l, l->cb[1], l->fence[1]);
			wait_forever(l, 1, &l->fence[0]);
			check_slot(l, 0);
			wait_forever(l, 1, &l->fence[1]);
			check_slot(l, 1);
		} else { /* not sent: the reply's bytes are merged around it */
			wait_forever(l, 1, &l->fence[0]);
			check_slot(l, 0);
		}

		fill_slot(l, 0, s0);
		submit(l, l->cb[0], l->fence[0]);
		submit(l, l->cb0_again, l->fence[1]);
		wait_forever(l, 1, &l->fence[1]);
		check_slot_shift(l, 0, 2 * l->dispatches[0]);
		wait_forever(l, 1, &l->fence[0]);
		check_slot_shift(l, 0, 2 * l->dispatches[0]);
	}
}

static void *lane_thread(void *p)
{
	lane_run(p);
	return NULL;
}

int main(int argc, char **argv)
{
	iterations = argc > 1 ? atoi(argv[1]) : 1000;
	unsigned seed = argc > 2 ? (unsigned)atoi(argv[2]) : 1;
	struct ctx c;
	ctx_init(&c, "vk-readback-stress");
	VkDescriptorSetLayoutBinding b = {.binding = 0, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT};
	VkDescriptorSetLayoutCreateInfo lci = {.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 1, .pBindings = &b};
	VkDescriptorSetLayout dsl;
	CHECK(vkCreateDescriptorSetLayout(c.dev, &lci, NULL, &dsl));
	VkPipelineLayoutCreateInfo plci = {.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &dsl};
	VkPipelineLayout pl;
	CHECK(vkCreatePipelineLayout(c.dev, &plci, NULL, &pl));
	VkComputePipelineCreateInfo cpci = {.sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
		.stage = {.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = shader(&c, spv_double_comp, sizeof spv_double_comp), .pName = "main"},
		.layout = pl};
	VkPipeline pipe;
	CHECK(vkCreateComputePipelines(c.dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));
	struct lane a, bl;
	lane_init(&a, &c, "lane A", seed, pipe, pl, dsl);
	lane_init(&bl, &c, "lane B", seed * 7919u + 1, pipe, pl, dsl);
	probes(&a, 100);
	long probe_bad = a.bad;
	a.other = bl.mem, bl.other = a.mem;
	pthread_t t;
	int e = pthread_create(&t, NULL, lane_thread, &bl);
	if (e) {
		fprintf(stderr, "vk-readback-stress: pthread_create: %s\n", strerror(e));
		return 1;
	}
	lane_run(&a);
	pthread_join(t, NULL);
	long bad = a.bad + bl.bad;
	long spurious = a.spurious + bl.spurious;
	printf("vk-readback-stress: %d submits per lane, 2 lanes, seed %u: %ld checks, %ld wrong (%ld in the probes), %ld VK_TIMEOUT without timeout; waits right after the submit %ld, two-thread %ld, all-pending %ld, polled first %ld\n",
	       iterations, seed, a.checks + bl.checks, bad, probe_bad, spurious, a.immediate + bl.immediate, a.two_waiter + bl.two_waiter, a.multi + bl.multi, a.polled + bl.polled);
	return bad || spurious ? 1 : 0;
}

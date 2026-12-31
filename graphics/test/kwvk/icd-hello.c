// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What a Vulkan program gets from vkCreateInstance, for icd-hello.mjs.
#include <stdio.h>
#include <vulkan/vulkan.h>

int main(void)
{
	VkInstanceCreateInfo ci = {.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO};
	VkInstance i = VK_NULL_HANDLE;
	VkResult r = vkCreateInstance(&ci, NULL, &i);
	printf("%d\n", r);
	if (r == VK_SUCCESS)
		vkDestroyInstance(i, NULL);
	return 0;
}

// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Kotaro Chikuba
import { CameraFrameStore, prepareCamera } from "./camera.ts";
import { dropGl, glSnapshots, prepareGl, startGl } from "./gl.ts";
import { inlineGpuLink, VirglGpuBackend } from "./gl-gpu.ts";
import {
	attachBluetoothController, attachSerialBackends, bootLocalKernel, prepareKernelBoot,
	type CreateKernelOptions, type KernelHandle, type KernelInstance, type Platform, type WorkerOption,
} from "./instance.ts";
import { BootError } from "./load.ts";
import { snapshotHoldsGpu } from "./snapshot.ts";
import { watchDefaultUser } from "./tty.ts";
import { attachUsbBackends } from "./usb.ts";
import { prepareVa, startVa } from "./va.ts";
import { prepareVk, startVk } from "./vk.ts";
import { checkWorkerOptions, createKernelInWorker, type WorkerKernel } from "./worker-host.ts";

/** SDK entry for a platform. Renderer hosts and worker creation live here. */
export function createKernelOn(platform: Platform, opts: CreateKernelOptions & { worker: true }): Promise<WorkerKernel>;
export function createKernelOn(platform: Platform, opts?: CreateKernelOptions & { worker?: false }): Promise<KernelInstance>;
export function createKernelOn(platform: Platform, opts?: CreateKernelOptions & WorkerOption): Promise<KernelHandle>;
export async function createKernelOn(platform: Platform, options: CreateKernelOptions & WorkerOption = {}): Promise<KernelHandle> {
	const { options: opts, ...context } = prepareKernelBoot(options);
	const { vopt, raw, mounts, commands, progress, log } = context;
	const hostVsock = !!vopt && !raw;
	// The renderer's state goes back only into a GPU snapshot session's renderer (GlOptions.snapshots); a
	// device side given whole (gpuBackend) is checked by the restore itself (Kernel.boot(): a GpuRestoreError
	// unless it is a session's).
	if (snapshotHoldsGpu(opts.restore) && !(opts.gpu && (glSnapshots(opts.gl) || opts.gpuBackend)))
		throw new BootError("boot", "snapshot: it holds GPU state; pass gl: { snapshots: true } and gpu");
	// Offer virgl before the guest probes the device. The renderer loads on
	// first use unless gl.eager is set.
	const gl = prepareGl(opts.gl, !!opts.gpu, hostVsock, platform.glModule?.(), log, !!opts.restore);
	// The renderer prepareGl() made goes with any failure before the kernel takes it (startGl()), a refused
	// restore included: browsers cap live WebGL2 contexts, and the caller may boot again at once.
	try {
		const vk = prepareVk(opts.vk, hostVsock, platform.vk?.(), log);
		const va = prepareVa(opts.va, hostVsock, log);
		await prepareCamera(opts.camera, log);
		const gpu = gl?.gpu;
		const cameraStore = va && va.opts.camera !== false && typeof opts.camera === "object" && opts.camera.read ? new CameraFrameStore() : undefined;
		const attach = (vm: KernelInstance | WorkerKernel) => {
			vm.attachGl(startGl(gl, vm.vsock, log));
			vm.attachVk(startVk(vk, vm.vsock, log));
			vm.attachVa(startVa(va, vm.vsock, log, gpu, cameraStore));
		};
		if (opts.worker) {
			checkWorkerOptions(platform, opts);
			const vm = await createKernelInWorker(platform, opts, progress, gpu, mounts, cameraStore);
			if (opts.distro !== undefined && vm.vsock) watchDefaultUser(vm.vsock, log);
			if (vm.serial) attachSerialBackends(vm.serial, typeof opts.serial === "object" ? opts.serial.attach : undefined, log);
			if (vm.bluetooth && typeof opts.bluetooth === "object" && opts.bluetooth.attach) attachBluetoothController(vm.bluetooth, opts.bluetooth.attach, log);
			if (vm.usb) attachUsbBackends(vm.usb, typeof opts.usb === "object" ? opts.usb.attach : undefined, log);
			vm.startMounts(mounts);
			vm.startCommands(commands);
			attach(vm);
			return vm;
		}
		// A GPU snapshot session's device side is one too (gl-gpu.ts), or snapshots are refused as before.
		return await bootLocalKernel(platform, opts, context, {
			cameraStore,
			createGpuBackend: gpu && (() => new VirglGpuBackend(inlineGpuLink(gpu), log, { snapshots: gl?.session })),
			attach,
		});
	} catch (e) {
		dropGl(gl);
		throw e;
	}
}

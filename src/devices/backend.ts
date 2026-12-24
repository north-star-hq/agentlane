import type { DeviceMemory } from '../registry/memory.ts';

export type Platform = 'ios' | 'android';

export const PLATFORM_NAME: Readonly<Record<Platform, string>> = { ios: 'iOS', android: 'Android' };

export const DEVICE_NOUN: Readonly<Record<Platform, string>> = { ios: 'an iOS simulator', android: 'an Android emulator' };

export interface SpecRequest {
  deviceType?: string | undefined;
  runtime?: string | undefined;
}

export interface DeviceSpec {
  deviceType: string;
  deviceTypeName: string;
  runtime: string;
  runtimeName: string;
  /**
   * The builds of the runtime and of the simulator software: a template is copied only under those it was made with. Absent
   * for a device no template is made for, and while they can't be read.
   */
  build?: string;
}

export interface BackendDevice {
  id: string;
  name: string;
  deviceType: string;
  runtime: string;
  booted: boolean;
  stopped?: boolean;
  serial?: string;
  disk?: DeviceDisk;
}

export interface DeviceDisk {
  paths: string[];
  bytes: number | null;
}

export type WhenRunning = 'shut-down' | 'refuse';

/** A device that is never booted and that no lane gets, kept to copy new devices from. */
export interface DeviceTemplate {
  name: string;
  id: string;
  /** What `make` recorded for `copy` to work from. */
  record: string;
}

/** What a template's maker asks and tells as it goes: the place in the pool it makes one in is any lane's to take. */
export interface TemplateTurn {
  /** Whether the template is still wanted of this maker; once false, it stays false. */
  goesOn(): boolean;
  /** Says that the device it booted has shut down, so that it needs no place any more. */
  shutDown(): void;
}

/** How a backend gives a new device what a first boot leaves, so its own first boot is a short one. */
export interface TemplateMaker {
  /**
   * Boots a device made for this, named `templateSetupName(name)`, and keeps what that left in a new device `name`, which
   * never boots. It throws once `turn` no longer goes on. When it throws, devices of either name may be left.
   */
  make(name: string, spec: DeviceSpec, turn: TemplateTurn): Promise<DeviceTemplate>;
  /**
   * Gives device `id`, which `create` just made, the template's data. `isCurrent` says whether the template is still the
   * one to copy, asked once its data is read. When it throws, `id` is as `create` left it; a TemplateUnfit means that no
   * later copy of this template can work either.
   */
  copy(template: DeviceTemplate, id: string, isCurrent: () => boolean): void;
}

export interface DeviceBackend {
  readonly platform: Platform;
  resolveSpec(request: SpecRequest): DeviceSpec;
  /** The names of the phones and tablets a device can be made as here, on the runtime asked for or else the newest. */
  deviceTypes(request: Pick<SpecRequest, 'runtime'>): string[];
  list(): BackendDevice[];
  create(name: string, spec: DeviceSpec): string;
  delete(id: string, whenRunning?: WhenRunning): void;
  shutdown(id: string): void;
  /** Resolves once the device has booted; `tell` hears what the caller should know about how it started. */
  boot(id: string, consolePort?: number, tell?: (note: string) => void, watch?: BootWatch): Promise<void>;
  /** Absent for a backend whose new devices always go through a full first boot. */
  readonly templates?: TemplateMaker;
  /** Whether emulators start here with less memory, and so do without the preinstalled apps a lane has no need of. */
  readonly slims?: boolean;
  /** Which of agentlane's own settings emulators start without here, until when and why; null when they have them all. */
  startsWithout?(): string | null;
  /** What a running emulator counts for in the memory budget; null for its platform's figure. */
  measure?(id: string): DeviceMemory | null;
}

/** A caller's side of a boot: what it asks of it, and what it hears while it waits. */
export interface BootWatch {
  /** Has an emulator start with the memory the emulator would give it; one that runs with less starts again. */
  stock?: boolean;
  /** Hears, as it happens and once, that the boot is taking a while. */
  slow?(note: string): void;
  /** Whether the lane the device boots for still holds it; a lane that has ended gets no more of the boot. */
  held?(): boolean;
}

export class DeviceBackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceBackendError';
  }
}

export class DeviceRunningError extends DeviceBackendError {
  constructor(id: string) {
    super(`${id} is running, so it is not deleted`);
    this.name = 'DeviceRunningError';
  }
}

export class TemplateUnfit extends DeviceBackendError {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateUnfit';
  }
}

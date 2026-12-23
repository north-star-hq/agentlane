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

export interface DeviceBackend {
  readonly platform: Platform;
  resolveSpec(request: SpecRequest): DeviceSpec;
  list(): BackendDevice[];
  create(name: string, spec: DeviceSpec): string;
  delete(id: string, whenRunning?: WhenRunning): void;
  shutdown(id: string): void;
  /** Resolves once the device has booted; `tell` hears what the caller should know about how it started. */
  boot(id: string, consolePort?: number, tell?: (note: string) => void, watch?: BootWatch): Promise<void>;
}

/** A caller's side of a boot, while it waits for it. */
export interface BootWatch {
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

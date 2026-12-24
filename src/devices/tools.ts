import type { ProcessIdentity } from '../processes.ts';

export type DeviceState = 'Booted' | 'Shutdown' | 'Creating' | 'Booting' | 'Shutting Down' | (string & {});

export interface DeviceInfo {
  udid: string;
  name: string;
  state: DeviceState;
  dataPath: string;
}

export interface Coordinate {
  latitude: number;
  longitude: number;
}

export type Appearance = 'light' | 'dark';

export type StatusBarFields = Record<string, string>;

/** What a SpringBoard that started logs: how the one before it ended, and when it can launch apps. */
export type SpringBoardEvent = { kind: 'exited'; at: Date; signal: string | undefined } | { kind: 'ready'; at: Date };

/** What the simulator log says about its simulated location: locationd stopping or starting it, an XCTest session ending. */
export interface LocationSimulationEvent {
  kind: 'stopped' | 'started' | 'test-session-ended';
  at: Date;
}

export interface SimTools {
  device(udid: string): Promise<DeviceInfo | undefined>;

  setLocation(udid: string, at: Coordinate): Promise<void>;
  readLocation(udid: string, since: Date): Promise<Coordinate | undefined>;
  /** Throws when the log takes longer than `timeoutMs` to read. */
  readLocationSimulation(udid: string, since: Date, timeoutMs: number): Promise<LocationSimulationEvent[]>;

  readHardwareKeyboard(udid: string): Promise<boolean | undefined>;
  writeHardwareKeyboard(udid: string, connected: boolean): Promise<void>;

  readKeyboardIntroShown(udid: string): Promise<boolean | undefined>;
  writeKeyboardIntroShown(udid: string, shown: boolean): Promise<void>;

  overrideStatusBar(udid: string, flags: readonly string[]): Promise<void>;
  readStatusBar(udid: string): Promise<StatusBarFields>;

  setAppearance(udid: string, appearance: Appearance): Promise<void>;
  readAppearance(udid: string): Promise<string | undefined>;

  appInstalled(udid: string, bundleId: string): Promise<boolean>;
  appRunning(udid: string, bundleId: string): Promise<boolean>;
  installApp(udid: string, appPath: string): Promise<void>;
  uninstallApp(udid: string, bundleId: string): Promise<void>;
  appContainer(udid: string, bundleId: string): Promise<string | undefined>;
  appCommandLine(udid: string, bundleId: string): Promise<string | undefined>;
  readAppDefault(udid: string, bundleId: string, key: string): Promise<string | undefined>;
  writeAppDefault(udid: string, bundleId: string, key: string, value: string): Promise<void>;
  deleteAppDefault(udid: string, bundleId: string, key: string): Promise<void>;
  /** Deletes every default written for the app from outside it, as `defaults write` in the simulator does; removing the app leaves them. */
  deleteAppDefaults(udid: string, bundleId: string): Promise<void>;

  readPlistString(file: string, key: string): Promise<string | undefined>;
  writePlistString(file: string, key: string, value: string): Promise<void>;

  launch(udid: string, bundleId: string, args: readonly string[]): Promise<void>;
  terminate(udid: string, bundleId: string): Promise<void>;
  openUrl(udid: string, url: string): Promise<void>;
  /** Deletes every keychain item on the simulator, every app's and the system's. */
  resetKeychain(udid: string): Promise<void>;
  /** Asks SpringBoard to exit with SIGTERM; launchd starts it again, and the apps still running keep running. */
  restartSpringBoard(udid: string): Promise<void>;
  readSpringBoardEvents(udid: string, since: Date): Promise<SpringBoardEvent[]>;
  shutdown(udid: string): Promise<void>;
  /** Boots a simulator that is shut down, with the services off that `writeServicesOff` named since it last booted. */
  boot(udid: string): Promise<void>;
  /** The launchd the simulator runs under, which starts and ends with each boot; undefined when none is found. */
  launchd(udid: string): Promise<ProcessIdentity | undefined>;

  /**
   * The launchd services that are turned off in the booted simulator, by label. Takes back a list `writeServicesOff` left
   * for a boot that was interrupted once it had begun, so that no later one starts with it.
   */
  readServicesOff(udid: string): Promise<string[]>;
  /** Has the next `boot` of a simulator that is shut down leave off, of the services in `among`, exactly those in `off`. */
  writeServicesOff(udid: string, off: ReadonlySet<string>, among: ReadonlySet<string>): Promise<void>;

  now(): Date;
  sleep(ms: number): Promise<void>;
}

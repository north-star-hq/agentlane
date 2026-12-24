import { CLI, TOOL } from '../name.ts';
import { upIt } from '../printed.ts';
import type { MobileConfig } from '../project/config.ts';
import type { Lane } from '../registry/types.ts';
import { deviceNoun } from './exec-devices.ts';
import { fileStamp, type UpRecord } from './lane-files.ts';

/** The file `up` installed the lane's app from, or why there is none to trust and, when `up` fixes that, how. */
export type UpAppFile = { file: string } | { why: string; fix?: string };

/**
 * The file `up` installed the lane's app from on the lane's device, as long as `up` found the config's app there after
 * the install, recorded the file as a build of the lane's app, and its size and latest change are as they were then; or
 * why there is none: AGENTLANE_APP and reset-app trust exactly this.
 */
export function upAppFile(
  record: Pick<UpRecord, 'app' | 'appNotFound' | 'appStamp' | 'bundleId'> | null,
  lane: Lane,
  mobile: MobileConfig | null,
): UpAppFile {
  const file = record?.app;
  const notFound = record?.appNotFound;
  if (notFound !== undefined) {
    return {
      why: `up installed ${notFound.file} on the lane's ${deviceNoun(lane)} last, and then didn't find ${notFound.bundleId} there`,
      fix: upInstallsFix(mobile, mobile?.app.bundleId ?? notFound.bundleId),
    };
  }
  if (file === undefined) {
    if (mobile?.hooks.build && mobile.app.output !== null) {
      return {
        why: `no record names the file up installed the lane's app from, as when up ran from an older ${TOOL}`,
        fix: `${CLI} up${upIt()} with this version records it`,
      };
    }
    return {
      why: `up didn't install the lane's app from a file, as it does from a build hook's app.${lane.device?.platform ?? 'ios'}.output`,
    };
  }
  const now = fileStamp(file);
  if (now === null) return { why: `${file}, the build up installed, is gone`, fix: `${CLI} up${upIt()} builds it again` };
  const installed = record?.appStamp;
  const there = `the lane's ${deviceNoun(lane)}`;
  if (installed === undefined || installed.device !== lane.device?.id) {
    return {
      why: `nothing records which build of ${file} up installed on ${there}`,
      fix: `${CLI} up${upIt()} installs it again`,
    };
  }
  if (installed.bundleId === undefined) {
    return {
      why: `nothing records which app ${file} is a build of, as when up ran from an older ${TOOL}`,
      fix: `${CLI} up${upIt()} with this version records it`,
    };
  }
  const app = mobile?.app.bundleId ?? record?.bundleId;
  if (installed.bundleId !== app) {
    return {
      why: `${file} is the build of ${installed.bundleId} up installed, and the lane's app is ${app ?? 'unnamed'} now`,
      fix: upInstallsFix(mobile, app ?? 'the app'),
    };
  }
  if (installed.size !== now.size || installed.mtimeMs !== now.mtimeMs) {
    return {
      why: `${file} has changed since up installed it on ${there}`,
      fix: `${CLI} up${upIt()} installs the new build there`,
    };
  }
  return { file };
}

/** How to get `app` onto the lane's device: `up` installs it with a build hook, and only checks it is there without one. */
export function upInstallsFix(mobile: MobileConfig | null, app: string): string {
  return mobile !== null && !mobile.hooks.build
    ? `up has no build hook to install ${app} with, so install it the way the project does, then run ${CLI} up${upIt()}`
    : `${CLI} up${upIt()} installs ${app}`;
}

export function untrustedReason(app: { why: string; fix?: string }): string {
  return app.fix === undefined ? app.why : `${app.why}; ${app.fix}`;
}

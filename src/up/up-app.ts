import { CLI, TOOL } from '../name.ts';
import type { MobileConfig } from '../project/config.ts';
import type { Lane } from '../registry/types.ts';
import { deviceNoun } from './exec-devices.ts';
import { fileStamp, type UpRecord } from './lane-files.ts';

/** The file `up` installed the lane's app from, or why there is none to trust and, when `up` fixes that, how. */
export type UpAppFile = { file: string } | { why: string; fix?: string };

/**
 * The file `up` installed the lane's app from on the lane's device, as long as its size and latest change are as they
 * were then; or why there is none: AGENTLANE_APP and reset-app trust exactly this.
 */
export function upAppFile(record: UpRecord | null, lane: Lane, mobile: MobileConfig | null): UpAppFile {
  const file = record?.app;
  if (file === undefined) {
    if (mobile?.hooks.build && mobile.app.output !== null) {
      return {
        why: `no record names the file up installed the lane's app from, as when up ran from an older ${TOOL}`,
        fix: `${CLI} up with this version records it`,
      };
    }
    return {
      why: `up didn't install the lane's app from a file, as it does from a build hook's app.${lane.device?.platform ?? 'ios'}.output`,
    };
  }
  const now = fileStamp(file);
  if (now === null) return { why: `${file}, the build up installed, is gone`, fix: `${CLI} up builds it again` };
  const installed = record?.appStamp;
  const there = `the lane's ${deviceNoun(lane)}`;
  if (installed === undefined || installed.device !== lane.device?.id) {
    return { why: `nothing records which build of ${file} up installed on ${there}`, fix: `${CLI} up installs it again` };
  }
  if (installed.size !== now.size || installed.mtimeMs !== now.mtimeMs) {
    return { why: `${file} has changed since up installed it on ${there}`, fix: `${CLI} up installs the new build there` };
  }
  return { file };
}

export function untrustedReason(app: { why: string; fix?: string }): string {
  return app.fix === undefined ? app.why : `${app.why}; ${app.fix}`;
}

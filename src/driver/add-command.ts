import { CLI } from '../name.ts';
import { declaredPlatforms, loadProjectConfig, upEach } from '../project/config.ts';
import type { Lane } from '../registry/types.ts';
import { laneDir, readUpRecord } from '../up/lane-files.ts';
import { upNamed } from '../up/up-command.ts';
import { fits, type ScreenKind } from './choose.ts';

const KEEPS = 'the servers and the data stay';

function phonePlatform(config: string): string | undefined {
  try {
    const project = loadProjectConfig(config);
    return [project.platform, ...declaredPlatforms(project)].find(platform => platform !== 'web');
  } catch {
    return undefined;
  }
}

/** The `up` for each app of a project's `apps` that is a website, or a phone app; undefined where it has none, or no `apps`. */
function upForEach(config: string, kind: 'phone' | 'browser'): string | undefined {
  try {
    const fit = loadProjectConfig(config).apps.filter(app => (app.web !== null) === (kind === 'browser'));
    return fit.length === 0 ? undefined : upEach(fit);
  } catch {
    return undefined;
  }
}

/** Whether `name` is one of the project's `apps`, and one that a call which needs `need` can be for. */
export function isAppFor(stateDir: string, { id }: Pick<Lane, 'id'>, need: ScreenKind, name: string): boolean {
  const record = readUpRecord(laneDir(stateDir, id));
  try {
    const app = record && loadProjectConfig(record.config).apps.find(one => one.name === name);
    return app != null && fits({ platform: app.web ? 'web' : (app.baseApp?.platform ?? 'ios') }, need);
  } catch {
    return false;
  }
}

/**
 * The command that gives a lane a phone or browser it doesn't have and leaves it its servers and its data: the `up` for
 * the one called `name`, or, for null, for the phone it gave back last or the one its project has an app for. A lane `up`
 * never ran for, or whose project has no phone app, claims a simulator, and one that came back without a phone it had only
 * claimed claims that again.
 */
export function addCommand(stateDir: string, lane: Pick<Lane, 'id' | 'worktree'>, name: string | null): string {
  const record = readUpRecord(laneDir(stateDir, lane.id));
  const each = name === null && record ? upForEach(record.config, 'phone') : undefined;
  if (each !== undefined) return `${each}   (it brings that phone up in this lane, and ${KEEPS}), then call again`;
  const phone = record?.released?.findLast(p => p !== 'web') ?? (record ? phonePlatform(record.config) : undefined);
  const wanted = name ?? phone;
  if (wanted === undefined) return `${CLI} claim --boot   (it gives this lane a simulator, and ${KEEPS}), then call again`;
  if (wanted === record?.lostClaim) {
    return `${CLI} claim --platform ${wanted} --boot   (it gives this lane one again, and ${KEEPS}), then call again`;
  }
  return `${upNamed(stateDir, lane, wanted)}   (it brings ${wanted} up in this lane, and ${KEEPS}), then call again`;
}

/** The command that gives a lane without a browser one with the web app open in it. */
export function addBrowserCommand(stateDir: string, { id }: Pick<Lane, 'id'>): string {
  const record = readUpRecord(laneDir(stateDir, id));
  const up = (record && upForEach(record.config, 'browser')) ?? `${CLI} up --platform web`;
  return `${up}   (it claims a browser and opens the web app in it)`;
}

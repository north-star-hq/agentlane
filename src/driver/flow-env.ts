import { APP_ID_ENV, ON_ENV, PLATFORM_ENV, sharedByApps } from '../hooks/env.ts';
import { loadProjectConfig, viewOrNull } from '../project/config.ts';
import { listed } from '../registry/format.ts';
import { UsageError } from '../registry/refusal.ts';
import { findScreen, sharedName, type LaneScreen } from '../registry/screens.ts';
import { configOf, laneDir, readRowRecord } from '../up/lane-files.ts';
import type { CallerLane } from './caller.ts';
import { UNTOUCHED } from './choose.ts';

/** A flow's variables, as a call gives them: for every phone it runs on, and for one of them by name. */
export interface FlowEnv {
  every: Record<string, string>;
  /** `USER` for the phone called `ios` is given as `ios:USER`, which no flow can read as a variable's own name. */
  one: { on: string; name: string; value: string }[];
}

export function readFlowEnv(given: Iterable<readonly [string, string]>): FlowEnv {
  const env: FlowEnv = { every: {}, one: [] };
  for (const [key, value] of given) {
    const at = key.indexOf(':');
    if (at === -1) env.every[key] = value;
    else if (at === 0 || at === key.length - 1) {
      throw new UsageError(`'${key}' is not a variable for one phone`, 'give it as the phone, a colon and the name: ios:USER');
    } else env.one.push({ on: key.slice(0, at), name: key.slice(at + 1), value });
  }
  return env;
}

function phoneMeant(called: readonly CallerLane[], { on, name }: { on: string; name: string }): LaneScreen {
  const lane = called[0]?.lane.id ?? '';
  const screens = called[0]?.screens ?? [];
  const names = called.map(({ screen }) => screen.name);
  const shared = sharedName(lane, screens, on);
  if (shared) throw shared;
  const found = findScreen(screens, on);
  if (found.kind === 'found' && names.includes(found.screen.name)) return found.screen;
  const why =
    found.kind === 'found'
      ? `and this run is for ${listed(names)}`
      : found.kind === 'several'
        ? `which could be ${listed(found.screens.map(s => s.name))}`
        : `and lane ${lane} has no phone called that`;
  throw new UsageError(
    `the variable ${on}:${name} is for ${on}, ${why}; ${UNTOUCHED}`,
    found.kind === 'found'
      ? `leave it out, or add ${found.screen.name} to the phones the run is for`
      : `use one of ${names.join(', ')}`,
  );
}

/** In a project with `apps`, the name of the phone's app and the ports of that app's own services; nothing in any other. */
function appVariables({ stateDir, lane, screen }: CallerLane): Record<string, string> {
  const { row, platform } = screen;
  const record = readRowRecord(laneDir(stateDir, row.id));
  if (!record) return {};
  try {
    const config = loadProjectConfig(configOf(record, platform));
    return config.apps.length === 0 ? {} : sharedByApps(lane, [viewOrNull(config, screen)]);
  } catch {
    return {};
  }
}

/**
 * The variables of the flow each phone of `called` runs, by the phone's row: its name, its platform, and its app by name
 * and id, with the ports of the app's own services in a project with `apps`, then what the call gives every phone, then what
 * it gives that one. Refuses a value for a phone the call isn't for.
 */
export function flowEnvs(
  called: readonly CallerLane[],
  { every, one }: FlowEnv,
  appId?: string,
): Map<string, Record<string, string>> {
  const own = one.map(({ on, name, value }) => ({ row: phoneMeant(called, { on, name }).row.id, name, value }));
  return new Map(
    called.map(one => {
      const { stateDir, screen } = one;
      const { name, platform, row } = screen;
      const app = appId ?? readRowRecord(laneDir(stateDir, row.id))?.bundleId ?? undefined;
      const env = {
        [ON_ENV]: name,
        [PLATFORM_ENV]: platform,
        ...appVariables(one),
        ...(app === undefined ? {} : { [APP_ID_ENV]: app }),
        ...every,
      };
      return [row.id, { ...env, ...Object.fromEntries(own.flatMap(o => (o.row === row.id ? [[o.name, o.value]] : []))) }];
    }),
  );
}

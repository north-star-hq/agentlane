import { isPhone } from '../driver/choose.ts';
import type { ProcessTable } from '../processes.ts';
import { readDataOn, readScreens } from '../registry/registry.ts';
import type { LaneScreen } from '../registry/screens.ts';
import type { Lane } from '../registry/types.ts';
import { changeRowRecord, laneDir, readRowRecord, stillRuns, type DataNote } from './lane-files.ts';
import { upForRow } from './up-command.ts';

/** Changes what the row of this folder has noted of the app data on its phone; null leaves nothing noted. */
export function changeDataNote(dir: string, change: (note: DataNote | null) => DataNote | null): void {
  changeRowRecord(dir, record => {
    const note = record.appData ?? null;
    const next = change(note);
    if (next === note) return record;
    const changed = { ...record };
    if (next === null) delete changed.appData;
    else changed.appData = next;
    return changed;
  });
}

/** What a caller hears of a phone whose app lost its data. */
export function dataGone(name: string): string {
  return `${name} came back without the data its app had, any sign-in included, since another lane has used its device or it got another one`;
}

function dataOfOthers(name: string, up: string): string {
  return `${name} is on a device that another phone or lane has used since ${name} last had it, so somebody else may be signed in there: ${up} starts its app with no data`;
}

/** Says each line once to one call, which has `heard` it from then on. */
export function onceEach(heard: Set<string>, say: (line: string) => void): (line: string) => void {
  return line => {
    if (heard.has(line)) return;
    heard.add(line);
    say(line);
  };
}

/** What an answer has to say of the app data on the phones it is for. */
export interface DataSaid {
  lines: string[];
  /** The answer went through with those lines, so no later one has to say them. */
  told: () => void;
}

const NOTHING_SAID: DataSaid = { lines: [], told: () => undefined };

/**
 * What a call has to say of the app data on the phones it is for, once they are awake: that it was lost, when no answer that
 * went through has said so, or that it is somebody else's, as after agentlane 0.8.0 or earlier brought the phone back.
 * `screens` is what the lane had as the call found it, `called` those of them the call is for, and `heard` what the call was
 * told already, by its own wake or by one it waited for. The only phone of a lane that was awake is not looked at. A record or registry
 * that can't be read leaves the call as it is.
 */
export function dataOnPhones(...of: Parameters<typeof lookAtData>): DataSaid {
  try {
    return lookAtData(...of);
  } catch {
    return NOTHING_SAID;
  }
}

function lookAtData(
  { stateDir, processes }: { stateDir: string; processes: ProcessTable },
  lane: Pick<Lane, 'id' | 'worktree'>,
  { screens, called, heard }: { screens: readonly LaneScreen[]; called: readonly LaneScreen[]; heard: ReadonlySet<string> },
): DataSaid {
  const beside = ({ platform }: LaneScreen) => screens.filter(s => s.platform === platform).length > 1;
  const many = screens.filter(isPhone).length > 1;
  const phones = called
    .filter(s => isPhone(s) && (many || s.park !== null))
    .map(phone => ({ phone, dir: laneDir(stateDir, phone.row.id) }))
    .filter(({ phone, dir }) => beside(phone) || readRowRecord(dir)?.appData !== undefined);
  if (phones.length === 0) return NOTHING_SAID;
  const now = readScreens(stateDir, lane.id);
  const data = readDataOn(
    stateDir,
    phones.map(({ phone }) => phone.row.id),
  );
  const lines: string[] = [];
  const said: { dir: string; device: string }[] = [];
  for (const { phone, dir } of phones) {
    const { name, platform, row } = phone;
    const screen = now.find(s => s.row.id === row.id && s.platform === platform);
    const device = screen?.row.device?.id;
    const record = readRowRecord(dir);
    if (device === undefined || screen?.park !== null || record === null) continue;
    const by = record.unready?.find(u => u.platform === platform)?.by;
    if (by && stillRuns({ running: pids => processes.startTimes(pids) }, by)) continue;
    const { say, told, cleared } = record.appData ?? {};
    if (say === undefined && told === device) continue;
    const others = data.get(row.id)?.of === "another's" && beside(phone);
    const line =
      say ?? (cleared === 'lost' ? dataGone(name) : others ? dataOfOthers(name, upForRow(stateDir, row, 'phone')) : undefined);
    if (line === undefined) continue;
    if (!heard.has(line)) lines.push(line);
    said.push({ dir, device });
  }
  const told = () => {
    for (const { dir, device } of said) {
      changeDataNote(dir, note => ({ ...(note?.cleared ? { cleared: note.cleared } : {}), told: device }));
    }
  };
  return { lines, told };
}

/** The same for a call on `called`, once it is over. */
export function dataAfter(
  called: readonly { stateDir: string; lane: Lane; screens: readonly LaneScreen[]; screen: LaneScreen }[],
  processes: ProcessTable,
  heard: ReadonlySet<string>,
): DataSaid {
  const [first] = called;
  if (!first) return NOTHING_SAID;
  const { stateDir, lane, screens } = first;
  return dataOnPhones({ stateDir, processes }, lane, { screens, called: called.map(({ screen }) => screen), heard });
}
